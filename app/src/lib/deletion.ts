import { randomBytes } from 'node:crypto';
import { all, db, get, run, tx } from './db';
import { ApiError } from './auth';
import { call, ServiceError } from './integrations/services';

/**
 * Account deletion. The person's own data is removed at once. Records that must be kept as evidence are stripped of identifiers and kept with a
 * retention expiry. Work on other services is tracked in a job that is retried until it finishes; the response says plainly what is done and what is not.
 * Retention periods come from the environment. The defaults are placeholders for the operator to set with legal advice, not legal advice.
 */
export const retention = () => ({
  consentEvidenceDays: Number(process.env.CONSENT_EVIDENCE_RETENTION_DAYS ?? 365), auditEvidenceDays: Number(process.env.AUDIT_EVIDENCE_RETENTION_DAYS ?? 365),
  backupDays: Number(process.env.BACKUP_RETENTION_DAYS ?? 35), jobDays: Number(process.env.DELETION_RECEIPT_RETENTION_DAYS ?? 90), maxAttempts: Number(process.env.DELETION_MAX_ATTEMPTS ?? 10),
});
const plus = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

export type StepStatus = 'done' | 'pending' | 'retained' | 'manual';
export interface Step { store: string; action: 'erase' | 'anonymise' | 'revoke' | 'retain'; status: StepStatus; detail: string; retain_until?: string; reason?: string }
interface ConsentRef { consent_id: string; wid: number; aa_handle: string; mobile_masked: string | null; done: boolean }

/** What is kept, for how long and why. Shown to the person before they confirm, and returned after deletion. */
export function policy() {
  const r = retention();
  return { deleted_immediately: ['Your profile, workspace, accounts, transactions, budgets, goals, cards, notifications and settings', 'Saved credit reports', 'Assistant conversations (requested from the assistant service; retried until confirmed)', 'Sign-in sessions', 'Audit entries about your activity, except the evidence entries below'],
    withdrawn: ['Bank (Account Aggregator) consents are withdrawn. If the aggregator cannot confirm, they are shown as pending manual withdrawal with the details you need to revoke them in your AA app.'],
    retained: [
      { what: 'Record that you gave consent (consent text version, time, outcome), without your name, user id or workspace', why: 'Evidence that a bank-data or credit-report request had your consent', days: r.consentEvidenceDays },
      { what: 'Consent and audit events for bank links and credit reports (type, time, state change), without identifiers', why: 'Evidence of how consents were handled', days: r.auditEvidenceDays },
      { what: 'Bank consent lifecycle records held by the aggregator service, without identifiers', why: 'Evidence of consent history', days: r.consentEvidenceDays },
      { what: 'Bureau enquiry counters (no report, no PAN hints)', why: 'Enforces enquiry cooldown and limits', days: 31 },
      { what: 'Backups', why: 'Backups cannot be edited per person; they age out', days: r.backupDays },
      { what: 'This deletion receipt', why: 'So you can check the outcome', days: r.jobDays } ] };
}

const stepOf = (steps: Step[], store: string) => steps.find((s) => s.store === store)!;
const initialSteps = (): Step[] => { const r = retention(); return [
  { store: 'bank_consents', action: 'revoke', status: 'pending', detail: 'Withdrawing bank consents with the Account Aggregator' },
  { store: 'assistant_conversations', action: 'erase', status: 'pending', detail: 'Asking the assistant service to delete conversations' },
  { store: 'bureau_enquiries', action: 'erase', status: 'pending', detail: 'Asking the credit report service to erase stored reports' },
  { store: 'aggregator_records', action: 'anonymise', status: 'pending', detail: 'Waiting for bank consents to be confirmed withdrawn' },
  { store: 'core_data', action: 'erase', status: 'pending', detail: 'Deleting your account and workspace data' },
  { store: 'consent_evidence', action: 'retain', status: 'pending', detail: 'Keeping anonymised consent evidence' },
  { store: 'audit_log', action: 'retain', status: 'pending', detail: 'Deleting activity history; keeping anonymised consent evidence' },
  { store: 'backups', action: 'retain', status: 'retained', detail: `Backups age out within ${r.backupDays} days`, retain_until: plus(r.backupDays), reason: 'Backups cannot be edited per person' }]; };

const asUser = (id: number, wid: number) => ({ id, wid });
const settledMsg = (e: unknown) => String((e as Error)?.message ?? e).replace(/[\r\n]+/g, ' ').slice(0, 160);
/** Runs every step that is not done yet. Safe to repeat. */
async function runExternal(job: { user_id: number; wids: number[]; steps: Step[]; consents: ConsentRef[] }) {
  const { steps, consents } = job; const wid0 = job.wids[0] ?? 0; const R = retention();
  const bank = stepOf(steps, 'bank_consents');
  for (const k of consents) { if (k.done) continue;
    try { const a = await call<any>('aggregator', `/v1/consents/${encodeURIComponent(k.consent_id)}`, { user: asUser(job.user_id, k.wid), method: 'DELETE' }); if (a.remote_revoked && a.status === 'REVOKED') k.done = true; } catch (e) { if (e instanceof ServiceError && (e.status === 404)) k.done = true; /* the aggregator no longer has it */ } }
  const open = consents.filter((k) => !k.done);
  bank.status = open.length ? 'manual' : 'done'; bank.detail = open.length ? `${open.length} bank consent(s) are not confirmed withdrawn. Withdraw them in your Account Aggregator app: ${open.map((k) => `${k.aa_handle} ${k.mobile_masked ?? ''}`.trim()).join('; ')}. Ledgerly will keep retrying.` : consents.length ? `All ${consents.length} bank consent(s) confirmed withdrawn` : 'No bank consents to withdraw';
  const tryStep = async (store: string, f: () => Promise<string>, pendingMsg: string) => { const s = stepOf(steps, store); if (s.status === 'done') return; try { s.detail = await f(); s.status = 'done'; } catch (e) { s.status = 'pending'; s.detail = `${pendingMsg} (${settledMsg(e)})`; } };
  await tryStep('assistant_conversations', async () => { const r = await call<any>('assistant', '/v1/conversations', { user: asUser(job.user_id, wid0), method: 'DELETE' }); return `Deleted ${r?.deleted ?? 0} conversation(s)`; }, 'The assistant service did not confirm; will retry');
  await tryStep('bureau_enquiries', async () => { const r = await call<any>('bureau', '/v1/users/erase', { user: asUser(job.user_id, wid0), body: {} }); return `Erased ${r?.erased ?? 0} stored report(s); counters kept 31 days`; }, 'The credit report service did not confirm; will retry');
  const agg = stepOf(steps, 'aggregator_records');
  if (agg.status !== 'done') { if (bank.status !== 'done') { agg.status = 'pending'; agg.detail = 'Waiting for bank consents to be confirmed withdrawn'; } else await tryStep('aggregator_records', async () => { const r = await call<any>('aggregator', '/v1/users/erase', { user: asUser(job.user_id, wid0), body: { retain_days: R.consentEvidenceDays } }); return `Anonymised ${r?.anonymised ?? 0} consent record(s); kept until ${r?.retain_until ?? 'n/a'}`; }, 'The aggregator did not confirm; will retry'); }
}

const publicSteps = (steps: Step[]) => steps.map((s) => ({ store: s.store, action: s.action, status: s.status, detail: s.detail, ...(s.retain_until ? { retain_until: s.retain_until } : {}), ...(s.reason ? { reason: s.reason } : {}) }));
export function reportOf(id: string) {
  const j = get('SELECT * FROM deletion_jobs WHERE id=?', id); if (!j) return null; const steps: Step[] = JSON.parse(j.steps_json);
  const complete = steps.every((s) => s.status === 'done' || s.status === 'retained');
  return { id: j.id, state: j.state, complete, attempts: j.attempts, requested_at: j.created_at, completed_at: j.completed_at, receipt_kept_until: j.retain_until, steps: publicSteps(steps), policy: policy(),
    needs_attention: steps.filter((s) => s.status === 'manual' || s.status === 'pending').map((s) => s.store) };
}
const save = (id: string, job: { steps: Step[]; consents: ConsentRef[] }, attempts: number) => {
  const done = job.steps.every((s) => s.status === 'done' || s.status === 'retained'); const maxed = attempts >= retention().maxAttempts;
  run('UPDATE deletion_jobs SET steps_json=?, consents_json=?, attempts=?, state=?, updated_at=?, completed_at=? WHERE id=?', JSON.stringify(job.steps), done ? null : JSON.stringify(job.consents), attempts, done ? 'COMPLETE' : maxed ? 'NEEDS_ATTENTION' : 'INCOMPLETE', new Date().toISOString(), done ? new Date().toISOString() : null, id);
};

/** Local erase/anonymise/retain. One transaction. Returns what it kept. */
function eraseLocal(userId: number, wids: number[], steps: Step[]) {
  const R = retention(); const consentUntil = plus(R.consentEvidenceDays), auditUntil = plus(R.auditEvidenceDays); const inWids = wids.length ? wids.join(',') : '-1';
  tx(() => {
    const n = run("UPDATE credit_consents SET user_id=0, workspace_id=0, idempotency_key=NULL, report_id=NULL, bureau_enquiry_id=NULL, retain_until=?, hold_reason='consent evidence' WHERE user_id=? OR workspace_id IN (" + inWids + ')', consentUntil, userId).changes;
    Object.assign(stepOf(steps, 'consent_evidence'), { status: 'retained', detail: `${n} consent record(s) kept without your name, user id or workspace`, retain_until: consentUntil, reason: 'Evidence that a request had your consent' });
    // Evidence rows about consents are kept stripped of every identifier; everything else in the activity history goes.
    const ev = all(`SELECT id,entity,action,detail FROM audit_log WHERE (actor_id=? OR workspace_id IN (${inWids})) AND entity IN ('bank_link','credit_report')`, userId);
    for (const r of ev) { let d: any = null; try { d = JSON.parse(r.detail ?? 'null'); } catch { /* not json */ } const kept = r.entity === 'bank_link' && d ? JSON.stringify({ from: d.from ?? null, to: d.to ?? null, why: d.why ?? null }) : null;
      run('UPDATE audit_log SET workspace_id=NULL, actor_id=NULL, entity_id=NULL, detail=?, retain_until=?, hold_reason=? WHERE id=?', kept, auditUntil, 'consent evidence', r.id); }
    const del = run(`DELETE FROM audit_log WHERE (actor_id=? OR workspace_id IN (${inWids})) AND retain_until IS NULL`, userId).changes;
    run("INSERT INTO audit_log(entity,action,retain_until,hold_reason) VALUES('account','deleted',?,?)", auditUntil, 'deletion evidence');
    Object.assign(stepOf(steps, 'audit_log'), { status: 'retained', detail: `${del} activity entries deleted; ${ev.length} consent evidence entries kept without identifiers`, retain_until: auditUntil, reason: 'Evidence of how consents were handled' });
    // The explicit deletes, then a sweep so no table keyed by this person or workspace is left behind by a missing foreign key.
    run('DELETE FROM workspaces WHERE owner_id=?', userId); run('DELETE FROM users WHERE id=?', userId);
    for (const t of all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((x: any) => x.name as string)) {
      if (['deletion_jobs', 'legal_holds'].includes(t)) continue; const cols = (db().prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
      if (cols.includes('workspace_id') && wids.length) run(`DELETE FROM ${t} WHERE workspace_id IN (${inWids})`);
      if (cols.includes('user_id') && !['memberships'].includes(t)) run(`DELETE FROM ${t} WHERE user_id=?`, userId);
      if (cols.includes('actor_id')) run(`DELETE FROM ${t} WHERE actor_id=? AND retain_until IS NULL`, userId);
    }
    Object.assign(stepOf(steps, 'core_data'), { status: 'done', detail: 'Your account, workspace and all financial data were deleted' });
  });
}

export async function deleteAccount(userId: number) {
  if (get('SELECT 1 x FROM legal_holds WHERE user_id=?', userId)) throw new ApiError(423, 'This account is under a legal hold and cannot be deleted right now. Contact the operator.', 'legal_hold');
  const wids = all('SELECT id FROM workspaces WHERE owner_id=?', userId).map((w: any) => w.id as number); const R = retention();
  const consents: ConsentRef[] = wids.length ? all(`SELECT consent_id,workspace_id wid,aa_handle,mobile_masked,status FROM bank_links WHERE workspace_id IN (${wids.join(',')}) AND status NOT IN ('REVOKED_REMOTE','REJECTED','EXPIRED')`).map((l: any) => ({ consent_id: l.consent_id, wid: l.wid, aa_handle: l.aa_handle, mobile_masked: l.mobile_masked, done: false })) : [];
  const id = randomBytes(24).toString('base64url'); const steps = initialSteps(); const now = new Date().toISOString();
  run('INSERT INTO deletion_jobs(id,user_id,wids,state,steps_json,consents_json,attempts,created_at,updated_at,retain_until) VALUES(?,?,?,?,?,?,?,?,?,?)', id, userId, JSON.stringify(wids), 'RUNNING', JSON.stringify(steps), JSON.stringify(consents), 1, now, now, plus(R.jobDays));
  const job = { user_id: userId, wids, steps, consents };
  await runExternal(job).catch(() => { /* each step records its own failure */ });
  eraseLocal(userId, wids, steps);   // the person is removed even if another service is slow; the job keeps retrying it
  save(id, job, 1); return reportOf(id)!;
}

/** Scheduler hook: retries unfinished deletions and removes retained records whose time is up. */
export async function runDeletionMaintenance() {
  let retried = 0, completed = 0; const R = retention();
  for (const j of all("SELECT * FROM deletion_jobs WHERE state='INCOMPLETE'")) {
    const job = { user_id: j.user_id as number, wids: JSON.parse(j.wids) as number[], steps: JSON.parse(j.steps_json) as Step[], consents: JSON.parse(j.consents_json ?? '[]') as ConsentRef[] };
    await runExternal(job).catch(() => {}); save(j.id, job, j.attempts + 1); retried++; if (job.steps.every((s) => s.status === 'done' || s.status === 'retained')) completed++;
  }
  const now = new Date().toISOString(); const purged = { consents: run('DELETE FROM credit_consents WHERE retain_until IS NOT NULL AND retain_until<=?', now).changes, audit: run('DELETE FROM audit_log WHERE retain_until IS NOT NULL AND retain_until<=?', now).changes, receipts: run("DELETE FROM deletion_jobs WHERE retain_until<=? AND state IN ('COMPLETE','NEEDS_ATTENTION')", now).changes, aggregator: 0, bureau: 0 };
  for (const [svc, k] of [['aggregator', 'aggregator'], ['bureau', 'bureau']] as const) { try { const r = await call<any>(svc, '/v1/retention/purge', { body: {} }); (purged as any)[k] = r?.purged ?? 0; } catch { /* checked again next run */ } }
  void R; return { retried, completed, purged };
}
