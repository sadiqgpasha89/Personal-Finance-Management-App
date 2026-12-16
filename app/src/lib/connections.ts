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
  for (const l of links.filter((x) => x.status === 'PENDING')) { try { const s = await call<{ status: string; expires_at: string }>('aggregator', `/v1/consents/${l.consent_id}`, { user: user(c) }); if (s.status !== l.status) { run('UPDATE bank_links SET status=?, expires_at=? WHERE id=?', s.status, s.expires_at, l.id); l.status = s.status; } } catch { /* the page still renders; status refreshes next time */ } }
  const accts = new Map(S.accountsWithBalance(c).map((a) => [a.id, a]));
  return links.map((l) => ({ ...l, accounts: all('SELECT * FROM linked_accounts WHERE link_id=?', l.id).map((a) => ({ ...a, local_balance: accts.get(a.account_id)?.balance ?? null, drift: a.reported_balance != null && accts.get(a.account_id) ? accts.get(a.account_id)!.balance - a.reported_balance : null })) }));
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
  const l = get('SELECT * FROM bank_links WHERE id=? AND workspace_id=?', id, c.wid); if (!l) throw new ApiError(404, 'Link not found');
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
export async function unlink(c: Ctx, id: number) {
  const l = get('SELECT * FROM bank_links WHERE id=? AND workspace_id=?', id, c.wid); if (!l) throw new ApiError(404, 'Link not found');
  await wrap(() => call('aggregator', `/v1/consents/${l.consent_id}`, { user: user(c), method: 'DELETE' })).catch(() => {}); run("UPDATE bank_links SET status='REVOKED' WHERE id=?", id); audit(c, 'bank_link', id, 'revoke');
}
/** Scheduler hook: refreshes every active link that has not synced in 24 hours. Imported data stays; only new transactions are added. */
export async function syncStaleLinks(maxAgeHours = 24) {
  let synced = 0, failed = 0, skipped = 0;
  for (const l of all(`SELECT l.*, w.owner_id FROM bank_links l JOIN workspaces w ON w.id=l.workspace_id WHERE l.status='ACTIVE' AND (l.last_sync_at IS NULL OR l.last_sync_at < datetime('now', ?))`, `-${maxAgeHours} hours`) as Row[]) {
    const c = ctxForUser(l.owner_id, l.workspace_id); if (!c) continue; try { await syncLink(c, l.id, 'scheduler'); synced++; } catch (e) { if ((e as ApiError).code === 'sync_in_progress') skipped++; else failed++; }
  }
  return { synced, failed, skipped };
}
