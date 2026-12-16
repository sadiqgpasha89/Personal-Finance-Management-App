import { randomUUID } from 'node:crypto';
import { all, get, run, tx, Row } from './db';
import { ApiError, Ctx, audit, ctxForUser } from './auth';
import * as S from './service';
import { call, ServiceError } from './integrations/services';

const PUBLIC_URL = () => process.env.PUBLIC_URL ?? 'http://localhost:3100';
const wrap = async <T,>(f: () => Promise<T>) => { try { return await f(); } catch (e) { if (e instanceof ServiceError) throw new ApiError(e.status === 503 ? 503 : e.status >= 500 ? 502 : e.status, e.status === 503 ? 'The bank-linking service is not running. Start the aggregator service.' : e.message, e.code, e.fields); throw e; } };
const user = (c: Ctx) => ({ id: c.userId, wid: c.wid });
const METHOD: Record<string, string> = { UPI: 'upi', CARD: 'card', ATM: 'cash', FT: 'netbanking', NEFT: 'netbanking', IMPS: 'netbanking', RTGS: 'netbanking' };

export const providers = (c: Ctx) => wrap(() => call('aggregator', '/v1/providers', { user: user(c) }));
export async function startLink(c: Ctx, b: { mobile: string; aa_handle: string; months?: number }) {
  const r = await wrap(() => call<{ id: string; approval_url: string }>('aggregator', '/v1/consents', { user: user(c), body: { ...b, redirect_url: `${PUBLIC_URL()}/connections` } }));
  run('INSERT INTO bank_links(workspace_id,consent_id,aa_handle,mobile_masked,status) VALUES(?,?,?,?,?)', c.wid, r.id, b.aa_handle, `${b.mobile.slice(0, 2)}XXXXXX${b.mobile.slice(-2)}`, 'PENDING'); audit(c, 'bank_link', null, 'start', { aa: b.aa_handle });
  return { approval_url: r.approval_url };
}
export async function listLinks(c: Ctx) {
  const links = all('SELECT * FROM bank_links WHERE workspace_id=? ORDER BY id DESC', c.wid);
  for (const l of links.filter((x) => RECONCILE_ON_VIEW.includes(x.status))) { await reconcile(c, l.id).catch(() => {}); Object.assign(l, get('SELECT * FROM bank_links WHERE id=?', l.id)); }   // the page still renders if the aggregator is down
  const accts = new Map(S.accountsWithBalance(c).map((a) => [a.id, a]));
  return links.map((l) => ({ ...publicLink(l), accounts: all('SELECT * FROM linked_accounts WHERE link_id=?', l.id).map((a) => ({ ...a, local_balance: accts.get(a.account_id)?.balance ?? null, drift: a.reported_balance != null && accts.get(a.account_id) ? accts.get(a.account_id)!.balance - a.reported_balance : null })) }));
}
export const LEASE_MS = 3 * 60_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export interface SyncCounts { inserted: number; duplicates: number; malformed: number; rejected: number }
/** One source transaction as the aggregator returns it, checked before anything touches the ledger. */
function validTxn(t: any): string | null {
  if (!t || typeof t !== 'object') return 'not an object';
  if (typeof t.txn_id !== 'string' || !t.txn_id.trim() || t.txn_id.length > 128) return 'bad transaction id';
  if (typeof t.date !== 'string' || !DATE.test(t.date) || Number.isNaN(Date.parse(t.date))) return 'bad date';
  if (!Number.isSafeInteger(t.amount) || Math.abs(t.amount) > 1e13) return 'bad amount';
  if (t.narration != null && (typeof t.narration !== 'string' || t.narration.length > 500)) return 'bad narration';
  return null;
}
/** Claims the link for one sync. Atomic: the UPDATE only matches when no unexpired lease exists, so two callers cannot both win. */
function claim(linkId: number, token: string, now = Date.now()) { return run('UPDATE bank_links SET lease_token=?, lease_until=? WHERE id=? AND (lease_until IS NULL OR lease_until < ?)', token, now + LEASE_MS, linkId, now).changes === 1; }
const release = (linkId: number, token: string) => run('UPDATE bank_links SET lease_token=NULL, lease_until=NULL WHERE id=? AND lease_token=?', linkId, token);

export async function syncLink(c: Ctx, id: number, trigger: 'user' | 'scheduler' = 'user') {
  let l = get('SELECT * FROM bank_links WHERE id=? AND workspace_id=?', id, c.wid); if (!l) throw new ApiError(404, 'Link not found');
  if (l.status === 'PENDING') l = (await reconcile(c, id).catch(() => l))!;   // the user may have approved at the AA since we last looked
  if (l.status !== 'ACTIVE') throw new ApiError(409, REVOKING.includes(l.status) ? 'This link is being withdrawn, so Ledgerly will not fetch any more data from it.' : `This link is ${l.status.toLowerCase().replace(/_/g, ' ')}, not active.`, 'link_not_active');
  const token = randomUUID();
  if (!claim(id, token)) throw new ApiError(409, 'A sync of this link is already running. Try again in a minute.', 'sync_in_progress');
  // Overlap the window by 3 days so a transaction that appeared late at the bank is still seen; the import ledger drops the repeats.
  const from = l.sync_cursor ? new Date(Date.parse(l.sync_cursor) - 3 * 86_400_000).toISOString().slice(0, 10) : undefined;
  const runId = Number(run("INSERT INTO sync_runs(workspace_id,link_id,trigger,started_at,window_from) VALUES(?,?,?,?,?)", c.wid, id, trigger, new Date().toISOString(), from ?? null).lastInsertRowid);
  const counts: SyncCounts = { inserted: 0, duplicates: 0, malformed: 0, rejected: 0 }; const problems: string[] = [];
  try {
    const data = await wrap(() => call<{ accounts: any[]; fetched_at: string }>('aggregator', `/v1/consents/${l.consent_id}/fetch`, { user: user(c), body: from ? { from } : {}, timeoutMs: 60_000 }));
    if (!data || !Array.isArray(data.accounts)) throw new ApiError(502, 'The aggregator returned an unreadable response', 'bad_response');
    let created = 0; const notes: string[] = []; let newest = l.sync_cursor as string | null;
    tx(() => {
      for (const a of data.accounts) {
        let la = get('SELECT * FROM linked_accounts WHERE link_id=? AND link_ref=?', l.id, a.link_ref);
        if (!la) {
          const name = `${a.fip_name} ${a.masked_acc}`.trim().slice(0, 60); const aid = Number(run(`INSERT INTO accounts(workspace_id,name,type,currency,opening_balance,spending) VALUES(?,?,?,?,?,?)`, c.wid, name, a.kind, a.currency, a.opening_balance ?? 0, 1).lastInsertRowid);
          const lid = Number(run('INSERT INTO linked_accounts(workspace_id,link_id,fip_id,fip_name,link_ref,masked_acc,account_id,reported_balance) VALUES(?,?,?,?,?,?,?,?)', c.wid, l.id, a.fip_id, a.fip_name, a.link_ref, a.masked_acc, aid, a.balance).lastInsertRowid);
          la = get('SELECT * FROM linked_accounts WHERE id=?', lid)!; created++;
        }
        const rules = S.loadRules(c.wid), mem = S.loadMemory(c.wid);
        for (const t of (Array.isArray(a.txns) ? a.txns : []) as any[]) {
          const bad = validTxn(t); if (bad) { counts.malformed++; if (problems.length < 5) problems.push(bad); continue; }
          try {
            // Savepoint per transaction: the ledger row and the transaction are accepted together or not at all.
            const outcome = tx(() => {
              if (run('INSERT OR IGNORE INTO aa_imports(account_id,external_id,link_id) VALUES(?,?,?)', la!.account_id, t.txn_id, l.id).changes === 0) return 'duplicate' as const;
              const tid = S.insertTxn(c, { account_id: la!.account_id, posted_date: t.date, amount: t.amount, description: String(t.narration || t.mode || 'Bank transaction').slice(0, 200), external_id: t.txn_id, payment_method: METHOD[t.mode] ?? null }, rules, mem);
              run('UPDATE aa_imports SET txn_id=? WHERE account_id=? AND external_id=?', tid, la!.account_id, t.txn_id); return 'inserted' as const;
            });
            if (outcome === 'duplicate') counts.duplicates++; else counts.inserted++;
            if (!newest || t.date > newest) newest = t.date;
          } catch (e) { counts.rejected++; if (problems.length < 5) problems.push(`${t.txn_id}: ${(e as Error).message}`); }
        }
        run('UPDATE linked_accounts SET reported_balance=? WHERE id=?', a.balance, la.id);
        const mine = S.accountsWithBalance(c).find((x) => x.id === la!.account_id)!; if (mine.balance !== a.balance) notes.push(`${a.fip_name}: Ledgerly shows ${(mine.balance / 100).toFixed(2)} but the bank reports ${(a.balance / 100).toFixed(2)}`);
      }
      // The cursor only moves forward over data that was fully accepted: if anything was rejected it stays before the earliest rejected day so a retry sees it again.
      const cursor = counts.rejected ? (l.sync_cursor as string | null) : newest;
      run("UPDATE bank_links SET last_sync_at=datetime('now'), last_sync_note=?, status='ACTIVE', sync_cursor=? WHERE id=?", notes.join('; ') || null, cursor, id);
      run("UPDATE sync_runs SET status=?, finished_at=?, inserted=?, duplicates=?, malformed=?, rejected=?, error=?, cursor_after=? WHERE id=?", counts.rejected || counts.malformed ? 'PARTIAL' : 'OK', new Date().toISOString(), counts.inserted, counts.duplicates, counts.malformed, counts.rejected, problems.join('; ') || null, cursor, runId);
    });
    audit(c, 'bank_link', id, 'sync', { ...counts, accounts: data.accounts.length });
    return { accounts: data.accounts.length, created_accounts: created, new_transactions: counts.inserted, already_imported: counts.duplicates, malformed: counts.malformed, rejected: counts.rejected, problems, drift_notes: notes, run_id: runId };
  } catch (e) {
    run("UPDATE sync_runs SET status='FAILED', finished_at=?, error=?, inserted=?, duplicates=?, malformed=?, rejected=? WHERE id=?", new Date().toISOString(), (e as Error).message.slice(0, 300), 0, 0, counts.malformed, counts.rejected, runId);
    throw e;   // nothing was committed for this run, so a retry starts clean
  } finally { release(id, token); }
}
// ---------- consent lifecycle ----------
// ACTIVE -> REVOKE_PENDING -> REVOKED_REMOTE            the AA itself reports the consent revoked (the only success)
//                          -> REVOCATION_FAILED         the revoke call failed; retry, or revoke in the AA app
// LOCAL_UNLINKED: older links that were hidden locally without ever hearing from the AA; reconciliation settles them.
// Leaving ACTIVE blocks every sync at once. Nothing here reports a consent as revoked on our own say-so.
export const REVOKING = ['REVOKE_PENDING', 'REVOCATION_FAILED', 'LOCAL_UNLINKED'];
const RECONCILE_ON_VIEW = ['PENDING', ...REVOKING];
const FROM_AA: Record<string, string> = { REVOKED: 'REVOKED_REMOTE', REVOKE_PENDING: 'REVOKE_PENDING', REVOCATION_FAILED: 'REVOCATION_FAILED', ACTIVE: 'ACTIVE', PENDING: 'PENDING', REJECTED: 'REJECTED', EXPIRED: 'EXPIRED' };
const safeError = (e: unknown) => String((e as Error)?.message ?? e).replace(/[\r\n]+/g, ' ').replace(/(bearer|token|key)\s*[:=]?\s*\S+/gi, '$1 [redacted]').slice(0, 200);

interface AaConsent { status: string; remote_status?: string | null; last_error?: string | null; revoke_attempts?: number; expires_at?: string | null; action_required?: string | null }
function setLinkState(c: Ctx, l: Row, to: string, aa: AaConsent | null, why: string, error?: string | null) {
  const from = l.status;
  run('UPDATE bank_links SET status=?, remote_status=COALESCE(?,remote_status), remote_checked_at=?, revocation_error=?, revoke_attempts=COALESCE(?,revoke_attempts), expires_at=COALESCE(?,expires_at) WHERE id=?', to, aa?.remote_status ?? null, new Date().toISOString(), to === 'REVOKED_REMOTE' ? null : (error ?? aa?.last_error ?? null), aa?.revoke_attempts ?? null, aa?.expires_at ?? null, l.id);
  if (from !== to || error) audit(c, 'bank_link', l.id, 'consent_state', { from, to, why, aa_status: aa?.remote_status ?? aa?.status ?? null, error: error ?? aa?.last_error ?? null });
  if (['REVOKE_PENDING', 'REVOCATION_FAILED'].includes(to) && !get('SELECT 1 x FROM notifications WHERE workspace_id=? AND dedupe_key=?', c.wid, `revoke:${l.id}:${to}`))
    run('INSERT INTO notifications(workspace_id,type,title,body,dedupe_key) VALUES(?,?,?,?,?)', c.wid, 'consent', 'Action needed: finish withdrawing your bank consent', `Ledgerly has stopped using ${l.aa_handle} link ${l.mobile_masked ?? ''}, but the Account Aggregator has not confirmed the consent is withdrawn. Open the AA app and revoke it, or retry from Bank links.`, `revoke:${l.id}:${to}`);
  return get('SELECT * FROM bank_links WHERE id=?', l.id)!;
}
const publicLink = (l: Row): Row => ({ ...l, action_required: REVOKING.includes(l.status) ? 'The Account Aggregator has not confirmed that this consent is withdrawn. Ledgerly will not fetch more data, but your bank permission stays active until the AA confirms. Retry, or revoke it in your AA app.' : null });

/** Asks the Account Aggregator what it holds for this link and updates our record to match. Never moves a withdrawing link back to ACTIVE. */
export async function reconcile(c: Ctx, id: number) {
  const l = get('SELECT * FROM bank_links WHERE id=? AND workspace_id=?', id, c.wid); if (!l) throw new ApiError(404, 'Link not found');
  if (['REVOKED_REMOTE', 'REJECTED', 'EXPIRED'].includes(l.status)) return l;
  const aa = await wrap(() => call<AaConsent>('aggregator', `/v1/consents/${l.consent_id}`, { user: user(c) }));
  let to = FROM_AA[aa.status] ?? l.status;
  if (REVOKING.includes(l.status) && !['REVOKED_REMOTE', 'EXPIRED', 'REJECTED'].includes(to)) to = l.status === 'LOCAL_UNLINKED' ? 'LOCAL_UNLINKED' : l.status;   // withdrawing stays withdrawing until the AA says REVOKED
  return setLinkState(c, l, to, aa, 'reconcile');
}

/** Withdraws the consent. Idempotent and safe to repeat: it is also the retry. Returns the honest state, which is not always "revoked". */
export async function unlink(c: Ctx, id: number) {
  let l = get('SELECT * FROM bank_links WHERE id=? AND workspace_id=?', id, c.wid); if (!l) throw new ApiError(404, 'Link not found');
  if (['REVOKED_REMOTE', 'REJECTED', 'EXPIRED'].includes(l.status)) return publicLink(l);
  // First: stop using it. From this point syncLink refuses the link, whatever happens next.
  if (l.status === 'ACTIVE' || l.status === 'PENDING') { run("UPDATE bank_links SET status='REVOKE_PENDING', revoke_requested_at=COALESCE(revoke_requested_at,?) WHERE id=?", new Date().toISOString(), id); audit(c, 'bank_link', id, 'revoke_requested', { from: l.status }); l = get('SELECT * FROM bank_links WHERE id=?', id)!; }
  try {
    const aa = await wrap(() => call<AaConsent & { remote_revoked?: boolean }>('aggregator', `/v1/consents/${l!.consent_id}`, { user: user(c), method: 'DELETE' }));
    return publicLink(setLinkState(c, l, aa.remote_revoked && aa.status === 'REVOKED' ? 'REVOKED_REMOTE' : aa.status === 'REVOCATION_FAILED' ? 'REVOCATION_FAILED' : 'REVOKE_PENDING', aa, 'unlink'));
  } catch (e) {
    // The aggregator did not answer or refused: say so. The link stays blocked and the user is told what to do.
    return publicLink(setLinkState(c, l, 'REVOCATION_FAILED', null, 'unlink_failed', safeError(e)));
  }
}
/** Scheduler hook: re-checks every link that is not settled with the AA, and retries withdrawals that did not complete (up to 6 tries). */
export async function reconcileAll(maxRetries = 6) {
  let checked = 0, retried = 0, settled = 0;
  for (const l of all(`SELECT l.*, w.owner_id FROM bank_links l JOIN workspaces w ON w.id=l.workspace_id WHERE l.status IN ('ACTIVE','PENDING','REVOKE_PENDING','REVOCATION_FAILED','LOCAL_UNLINKED')`) as Row[]) {
    const c = ctxForUser(l.owner_id, l.workspace_id); if (!c) continue;
    try {
      let cur: Row = await reconcile(c, l.id); checked++;
      if (REVOKING.includes(cur.status) && (cur.revoke_attempts ?? 0) < maxRetries) { await unlink(c, l.id); retried++; cur = get('SELECT * FROM bank_links WHERE id=?', l.id)!; }
      if (l.status !== cur.status && cur.status === 'REVOKED_REMOTE') settled++;
    } catch { /* the aggregator is unreachable: the stored state stands and is checked again next run */ }
  }
  return { checked, retried, settled };
}
/** Scheduler hook: refreshes every active link that has not synced in 24 hours. Imported data stays; only new transactions are added. */
export async function syncStaleLinks(maxAgeHours = 24) {
  let synced = 0, failed = 0, skipped = 0;
  for (const l of all(`SELECT l.*, w.owner_id FROM bank_links l JOIN workspaces w ON w.id=l.workspace_id WHERE l.status='ACTIVE' AND (l.last_sync_at IS NULL OR l.last_sync_at < datetime('now', ?))`, `-${maxAgeHours} hours`) as Row[]) {
    const c = ctxForUser(l.owner_id, l.workspace_id); if (!c) continue; try { await syncLink(c, l.id, 'scheduler'); synced++; } catch (e) { if ((e as ApiError).code === 'sync_in_progress') skipped++; else failed++; }
  }
  return { synced, failed, skipped };
}
