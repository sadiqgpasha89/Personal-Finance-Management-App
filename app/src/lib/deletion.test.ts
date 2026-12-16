import { describe, it, expect, beforeEach, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
// A scriptable stand-in for the other services: records every call and lets a test make one of them fail or refuse.
const calls: { svc: string; path: string; method?: string; user?: any }[] = []; const mode: Record<string, 'ok' | 'down' | 'unconfirmed'> = { assistant: 'ok', bureau: 'ok', aggregator: 'ok', aggErase: 'ok' as any };
vi.mock('./integrations/services', async (orig) => { const m: any = await orig(); return { ...m, call: async (svc: string, path: string, o: any) => { calls.push({ svc, path, method: o?.method, user: o?.user });
  const down = () => { throw new m.ServiceError(503, 'unavailable', 'service down'); };
  if (svc === 'assistant') { if (mode.assistant === 'down') down(); return { deleted: 3 }; }
  if (svc === 'bureau') { if (path.includes('purge')) return { purged: 0 }; if (mode.bureau === 'down') down(); return { erased: 2 }; }
  if (svc === 'aggregator') { if (path.includes('purge')) return { purged: 0 }; if (path === '/v1/users/erase') { if ((mode as any).aggErase === 'down') down(); return { anonymised: 1, retain_until: '2027-12-01T00:00:00.000Z' }; }
    if (mode.aggregator === 'down') down(); return mode.aggregator === 'unconfirmed' ? { status: 'REVOKE_PENDING', remote_revoked: false } : { status: 'REVOKED', remote_revoked: true }; }
  return {}; } }; });
import { createUser } from './auth';
import { all, get, run } from './db';
import { deleteAccount, reportOf, runDeletionMaintenance, policy } from './deletion';
import { setServiceAuth } from './integrations/services';
import { ids, trust } from '../../../packages/shared/src/testing';
setServiceAuth(ids.core, trust);

let n = 0;
/** A user with bank links, accounts, transactions, credit consents and reports, assistant data (remote), notifications and audit history. */
function seedUser() {
  n++; const a = createUser(`del${n}@example.test`, `Del ${n}`, 'correct-horse-9'); const { uid, wid } = a;
  run("INSERT INTO accounts(workspace_id,name,type,currency,opening_balance) VALUES(?,?,?,?,?)", wid, 'Bank', 'savings', 'INR', 0); const acc = get('SELECT id FROM accounts WHERE workspace_id=?', wid)!.id;
  run("INSERT INTO transactions(workspace_id,account_id,posted_date,amount,currency,base_amount,kind,description) VALUES(?,?,'2026-01-01',500,'INR',500,'income','Salary ACME')", wid, acc);
  run("INSERT INTO bank_links(workspace_id,consent_id,aa_handle,mobile_masked,status) VALUES(?,?,?,?,?)", wid, `cons-${n}-a`, 'anumati', 'XXXXXX3210', 'ACTIVE'); run("INSERT INTO bank_links(workspace_id,consent_id,aa_handle,mobile_masked,status) VALUES(?,?,?,?,?)", wid, `cons-${n}-b`, 'finvu', 'XXXXXX3210', 'REVOKED_REMOTE');
  run("INSERT INTO credit_consents(workspace_id,user_id,purpose,text_version,idempotency_key,outcome) VALUES(?,?,?,?,?,?)", wid, uid, 'View my own credit report', 'v1', `k-${n}-aaaaaaaa`, 'fetched');
  run("INSERT INTO credit_reports(workspace_id,provider,sample,pan_last4,score,payload_json) VALUES(?,?,?,?,?,?)", wid, 'sandbox', 1, '234F', 700, '{"subject":{"name":"Del"}}');
  run("INSERT INTO notifications(workspace_id,type,title,body) VALUES(?,?,?,?)", wid, 'info', 'Hi', 'Salary ACME arrived');
  for (const [e, act, d] of [['bank_link', 'consent_state', { from: 'ACTIVE', to: 'REVOKE_PENDING', why: 'unlink', error: 'mobile 9876543210 failed' }], ['credit_report', 'fetch', { provider: 'sandbox' }], ['account', 'create', { name: 'Bank' }]] as const)
    run("INSERT INTO audit_log(workspace_id,actor_id,entity,entity_id,action,detail) VALUES(?,?,?,?,?,?)", wid, uid, e, 1, act, JSON.stringify(d));
  return { uid, wid };
}
/** Every table in the database that still has a row naming this user or workspace. */
function orphans(uid: number, wid: number) {
  const out: string[] = [];
  for (const t of all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((x: any) => x.name)) {
    if (['deletion_jobs', 'legal_holds'].includes(t)) continue; const cols = (all(`PRAGMA table_info(${t})`) as any[]).map((c) => c.name);
    if (cols.includes('workspace_id') && get(`SELECT 1 x FROM ${t} WHERE workspace_id=?`, wid)) out.push(`${t}.workspace_id`);
    if (cols.includes('user_id') && get(`SELECT 1 x FROM ${t} WHERE user_id=?`, uid)) out.push(`${t}.user_id`);
    if (cols.includes('actor_id') && get(`SELECT 1 x FROM ${t} WHERE actor_id=?`, uid)) out.push(`${t}.actor_id`);
  }
  return out;
}
beforeEach(() => { calls.length = 0; mode.assistant = mode.bureau = mode.aggregator = 'ok'; (mode as any).aggErase = 'ok'; });

describe('account deletion', () => {
  it('deletes a user with bank links, credit data, assistant conversations, transactions and audit history, leaves no orphans, and reports every store', async () => {
    const { uid, wid } = seedUser(); const other = seedUser();
    const r = await deleteAccount(uid);
    expect(r.complete).toBe(true); expect(r.state).toBe('COMPLETE'); expect(r.steps.map((s) => s.store)).toEqual(['bank_consents', 'assistant_conversations', 'bureau_enquiries', 'aggregator_records', 'core_data', 'consent_evidence', 'audit_log', 'backups']);
    expect(r.steps.every((s) => s.status === 'done' || s.status === 'retained')).toBe(true); expect(r.steps.find((s) => s.store === 'bank_consents')!.detail).toMatch(/1 bank consent/);
    expect(get('SELECT 1 x FROM users WHERE id=?', uid)).toBeUndefined(); expect(get('SELECT 1 x FROM workspaces WHERE id=?', wid)).toBeUndefined();
    expect(orphans(uid, wid)).toEqual([]);
    expect(calls.filter((c) => c.svc === 'aggregator' && c.method === 'DELETE').map((c) => c.path)).toEqual([`/v1/consents/cons-${n - 1}-a`]);   // the already-withdrawn link is not touched again
    for (const s of ['assistant', 'bureau']) expect(calls.some((c) => c.svc === s && c.user?.id === uid)).toBe(true);
    expect(get('SELECT 1 x FROM users WHERE id=?', other.uid)).toBeDefined(); expect(get('SELECT COUNT(*) n FROM transactions WHERE workspace_id=?', other.wid)!.n).toBe(1); expect(get('SELECT COUNT(*) n FROM audit_log WHERE workspace_id=?', other.wid)!.n).toBe(3);
  });

  it('keeps only identifier-free evidence, each with a retention expiry and reason', async () => {
    const { uid, wid } = seedUser(); await deleteAccount(uid);
    const cc = all('SELECT * FROM credit_consents WHERE user_id=0 AND hold_reason IS NOT NULL'); expect(cc.length).toBeGreaterThanOrEqual(1);
    for (const r of cc) { expect(r).toMatchObject({ user_id: 0, workspace_id: 0, idempotency_key: null }); expect(Date.parse(r.retain_until)).toBeGreaterThan(Date.now() + 300 * 86_400_000); expect(r.hold_reason).toBeTruthy(); }
    const ev = all('SELECT * FROM audit_log WHERE retain_until IS NOT NULL'); expect(ev.map((e: any) => e.entity).sort()).toEqual(expect.arrayContaining(['account', 'bank_link', 'credit_report']));
    for (const e of ev) { expect(e.actor_id).toBeNull(); expect(e.workspace_id).toBeNull(); expect(e.entity_id).toBeNull(); expect(e.hold_reason).toBeTruthy(); }
    const dump = JSON.stringify(ev); expect(dump).not.toContain('9876543210'); expect(dump).not.toContain('Bank'); expect(JSON.parse(ev.find((e: any) => e.entity === 'bank_link')!.detail)).toEqual({ from: 'ACTIVE', to: 'REVOKE_PENDING', why: 'unlink' });
    expect(all('SELECT * FROM audit_log WHERE workspace_id=?', wid)).toHaveLength(0);
  });

  it('does not report completion while the assistant or bureau has not confirmed, and retries until it has', async () => {
    const { uid, wid } = seedUser(); mode.assistant = 'down'; mode.bureau = 'down';
    const r = await deleteAccount(uid); expect(r.complete).toBe(false); expect(r.state).toBe('INCOMPLETE'); expect(r.needs_attention).toEqual(['assistant_conversations', 'bureau_enquiries']);
    expect(r.steps.find((s) => s.store === 'assistant_conversations')!.status).toBe('pending'); expect(r.steps.find((s) => s.store === 'core_data')!.status).toBe('done'); expect(orphans(uid, wid)).toEqual([]);
    const m1 = await runDeletionMaintenance(); expect(m1.retried).toBe(1); expect(m1.completed).toBe(0); expect(reportOf(r.id)!.complete).toBe(false); expect(reportOf(r.id)!.attempts).toBe(2);
    mode.assistant = 'ok'; const m2 = await runDeletionMaintenance(); expect(m2.completed).toBe(0); expect(reportOf(r.id)!.needs_attention).toEqual(['bureau_enquiries']);
    mode.bureau = 'ok'; const m3 = await runDeletionMaintenance(); expect(m3.completed).toBe(1); const done = reportOf(r.id)!; expect(done.complete).toBe(true); expect(done.state).toBe('COMPLETE'); expect(get('SELECT consents_json c FROM deletion_jobs WHERE id=?', r.id)!.c).toBeNull();
    expect((await runDeletionMaintenance()).retried).toBe(0);
  });

  it('shows bank consents that the aggregator cannot confirm as pending manual withdrawal, and does not anonymise the aggregator records until they are settled', async () => {
    const { uid } = seedUser(); mode.aggregator = 'unconfirmed';
    const r = await deleteAccount(uid); expect(r.complete).toBe(false); const bank = r.steps.find((s) => s.store === 'bank_consents')!; expect(bank.status).toBe('manual'); expect(bank.detail).toMatch(/anumati XXXXXX3210/); expect(bank.detail).toMatch(/Withdraw them in your Account Aggregator app/);
    expect(r.steps.find((s) => s.store === 'aggregator_records')!.status).toBe('pending'); expect(calls.some((c) => c.path === '/v1/users/erase' && c.svc === 'aggregator')).toBe(false);
    await runDeletionMaintenance(); expect(reportOf(r.id)!.steps.find((s) => s.store === 'bank_consents')!.status).toBe('manual');
    mode.aggregator = 'ok'; await runDeletionMaintenance(); const fin = reportOf(r.id)!; expect(fin.complete).toBe(true); expect(fin.steps.find((s) => s.store === 'aggregator_records')!.detail).toMatch(/Anonymised 1/);
  });

  it('stops retrying after the maximum and flags the job for attention', async () => {
    process.env.DELETION_MAX_ATTEMPTS = '2'; try { const { uid } = seedUser(); mode.assistant = 'down'; const r = await deleteAccount(uid); await runDeletionMaintenance(); expect(reportOf(r.id)!.state).toBe('NEEDS_ATTENTION'); const c0 = calls.length; await runDeletionMaintenance(); expect(calls.length).toBe(c0 + 2 /* only the two retention purges */); } finally { delete process.env.DELETION_MAX_ATTEMPTS; }
  });

  it('refuses while a legal hold is in place and changes nothing', async () => {
    const { uid, wid } = seedUser(); run("INSERT INTO legal_holds(user_id,reason) VALUES(?,?)", uid, 'court order'); await expect(deleteAccount(uid)).rejects.toMatchObject({ status: 423, code: 'legal_hold' });
    expect(get('SELECT 1 x FROM users WHERE id=?', uid)).toBeDefined(); expect(get('SELECT COUNT(*) n FROM transactions WHERE workspace_id=?', wid)!.n).toBe(1); expect(calls).toHaveLength(0); expect(get('SELECT COUNT(*) n FROM deletion_jobs WHERE user_id=?', uid)!.n).toBe(0);
  });

  it('removes retained records and old receipts once their retention has expired', async () => {
    const { uid } = seedUser(); const r = await deleteAccount(uid); expect(all('SELECT 1 FROM credit_consents WHERE retain_until IS NOT NULL').length).toBeGreaterThan(0);
    run("UPDATE credit_consents SET retain_until='2000-01-01T00:00:00.000Z' WHERE retain_until IS NOT NULL"); run("UPDATE audit_log SET retain_until='2000-01-01T00:00:00.000Z' WHERE retain_until IS NOT NULL"); run("UPDATE deletion_jobs SET retain_until='2000-01-01T00:00:00.000Z'");
    const m = await runDeletionMaintenance(); expect(m.purged.consents).toBeGreaterThan(0); expect(m.purged.audit).toBeGreaterThan(0); expect(m.purged.receipts).toBeGreaterThan(0);
    expect(all('SELECT 1 FROM credit_consents WHERE retain_until IS NOT NULL')).toHaveLength(0); expect(all('SELECT 1 FROM audit_log WHERE retain_until IS NOT NULL')).toHaveLength(0); expect(reportOf(r.id)).toBeNull();
    expect(calls.filter((c) => c.path === '/v1/retention/purge').map((c) => c.svc).sort()).toEqual(['aggregator', 'bureau']);
  });

  it('never gives a new user the id of a deleted one, so a pending deletion job can only ever act on the person who asked', async () => {
    const a = seedUser(); mode.assistant = 'down'; await deleteAccount(a.uid); const b = seedUser(); expect(b.uid).toBeGreaterThan(a.uid);
    mode.assistant = 'ok'; calls.length = 0; await runDeletionMaintenance(); expect(calls.filter((c) => c.svc === 'assistant').map((c) => c.user.id)).toEqual([a.uid]); expect(get('SELECT 1 x FROM users WHERE id=?', b.uid)).toBeDefined();
  });

  it('explains what is deleted, what is kept, for how long and why', () => {
    const p = policy(); expect(p.deleted_immediately.length).toBeGreaterThan(2); expect(p.retained.every((x) => x.what && x.why && x.days > 0)).toBe(true); expect(p.retained.map((x) => x.what).join(' ')).toMatch(/Backups/);
    process.env.CONSENT_EVIDENCE_RETENTION_DAYS = '1000'; try { expect(policy().retained[0].days).toBe(1000); } finally { delete process.env.CONSENT_EVIDENCE_RETENTION_DAYS; }
  });
});
