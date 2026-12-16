import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
const calls: any[] = []; let aggData: any = { accounts: [] }; let gate: Promise<void> | null = null; let failFetch: Error | null = null;
vi.mock('./integrations/services', async (orig) => { const m: any = await orig(); return { ...m, call: async (svc: string, path: string, o: any) => {
  calls.push({ svc, path, o });
  if (path === '/v1/consents' && o?.body) return { id: 'agg-' + calls.length, approval_url: 'http://x/approve' };
  if (path.endsWith('/fetch')) { if (gate) await gate; if (failFetch) throw failFetch; return JSON.parse(JSON.stringify(aggData)); }
  return { status: 'ACTIVE', expires_at: '2027-01-01' }; } }; });
import { all, get, run } from './db';
import { createUser, Ctx } from './auth';
import * as S from './service';
import { startLink, syncLink, syncStaleLinks, LEASE_MS } from './connections';
import { setServiceAuth } from './integrations/services';
import { ids, trust } from '../../../packages/shared/src/testing';
setServiceAuth(ids.core, trust);

let c: Ctx; let linkId: number;
const acct = (txns: any[], balance: number, over: any = {}) => ({ fip_id: 'HDFC-FIP', fip_name: 'HDFC Bank', link_ref: 'ref1', masked_acc: 'XXXX1234', kind: 'savings', currency: 'INR', balance, opening_balance: 0, txns, ...over });
const t = (id: any, amount: any, date = '2026-10-05', extra: any = {}) => ({ txn_id: id, date, amount, mode: 'OTHERS', narration: 'n ' + id, balance: null, reference: null, ...extra });
const count = () => (get('SELECT COUNT(*) n FROM transactions WHERE workspace_id=?', c.wid) as any).n as number;
const bal = () => S.accountsWithBalance(c).find((x) => x.name.startsWith('HDFC'))!.balance as number;
beforeAll(async () => {
  const a = createUser('aa@example.test', 'Asha', 'correct-horse-9'); c = { userId: a.uid, wid: a.wid, email: 'aa@example.test', name: 'Asha', base: 'INR', startDay: 1, privacy: false, role: 'owner' };
  run("UPDATE workspaces SET base_currency='INR' WHERE id=?", c.wid); await startLink(c, { mobile: '9876543210', aa_handle: 'anumati' }); linkId = get('SELECT id FROM bank_links')!.id;
});
beforeEach(() => { gate = null; failFetch = null; run('UPDATE bank_links SET lease_token=NULL, lease_until=NULL WHERE id=?', linkId); });

describe('AA import idempotency against the real schema', () => {
  it('imports a transaction id that appears twice in one response once, and reports the duplicate', async () => {
    aggData = { accounts: [acct([t('d1', 1000), t('d1', 1000), t('d2', -250)], 750)] };
    const r = await syncLink(c, linkId); expect(r).toMatchObject({ new_transactions: 2, already_imported: 1, malformed: 0, rejected: 0 });
    expect(count()).toBe(2); expect(bal()).toBe(750);
    expect(get('SELECT status,inserted,duplicates FROM sync_runs WHERE id=?', r.run_id)).toMatchObject({ status: 'OK', inserted: 2, duplicates: 1 });
  });
  it('replaying the same response (as after a restart) changes neither the balance nor the transaction count', async () => {
    const before = { n: count(), b: bal() };
    for (let i = 0; i < 3; i++) expect(await syncLink(c, linkId)).toMatchObject({ new_transactions: 0, already_imported: 3 });
    expect({ n: count(), b: bal() }).toEqual(before);
  });
  it('the database itself refuses a second row for the same source id, and ids that are empty or longer than 128 characters', () => {
    const acc = get('SELECT account_id a FROM linked_accounts LIMIT 1')!.a;
    expect(() => run("INSERT INTO aa_imports(account_id,external_id) VALUES(?,'d1')", acc)).toThrow(/UNIQUE|constraint/i);
    expect(() => run("INSERT INTO aa_imports(account_id,external_id) VALUES(?,'')", acc)).toThrow(/CHECK|constraint/i);
    expect(() => run('INSERT INTO aa_imports(account_id,external_id) VALUES(?,?)', acc, 'x'.repeat(129))).toThrow(/CHECK|constraint/i);
  });
  it('a transaction the user deleted is not brought back by the next sync', async () => {
    run("UPDATE transactions SET deleted_at=datetime('now') WHERE external_id='d2'"); const live = (get("SELECT COUNT(*) n FROM transactions WHERE deleted_at IS NULL") as any).n;
    expect(await syncLink(c, linkId)).toMatchObject({ new_transactions: 0 }); expect((get('SELECT COUNT(*) n FROM transactions WHERE deleted_at IS NULL') as any).n).toBe(live);
    run("UPDATE transactions SET deleted_at=NULL WHERE external_id='d2'");
  });
});

describe('concurrent syncs', () => {
  it('while one sync of a link is running, a second request is refused (409) and nothing is imported twice', async () => {
    let open!: () => void; gate = new Promise<void>((r) => { open = r; });
    aggData = { accounts: [acct([t('c1', 100), t('c2', 200)], 1_050)] }; const n0 = count();
    const first = syncLink(c, linkId); await Promise.resolve();
    await expect(syncLink(c, linkId, 'scheduler')).rejects.toMatchObject({ status: 409, code: 'sync_in_progress' });
    run("UPDATE bank_links SET last_sync_at='2000-01-01'");
    expect((await syncStaleLinks(0))).toMatchObject({ synced: 0, skipped: 1 });   // the scheduler path skips a busy link instead of counting a failure
    open(); await first; expect(count() - n0).toBe(2);
    expect(await syncLink(c, linkId)).toMatchObject({ new_transactions: 0, already_imported: 2 });   // lease released: the next sync is allowed
  });
  it('even if the lease is lost (expired mid-flight, or another process), the unique ledger still yields one row per source id', async () => {
    let open!: () => void; gate = new Promise<void>((r) => { open = r; });
    aggData = { accounts: [acct([t('p1', 10), t('p2', 20), t('p3', 30)], 1_110)] }; const n0 = count();
    const a = syncLink(c, linkId); await Promise.resolve();
    run('UPDATE bank_links SET lease_until=? WHERE id=?', Date.now() - 1, linkId);   // the lease expires while the first fetch is still waiting
    const b = syncLink(c, linkId); await Promise.resolve(); open();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.new_transactions + rb.new_transactions).toBe(3); expect(ra.already_imported + rb.already_imported).toBe(3);
    expect(count() - n0).toBe(3); expect((get("SELECT COUNT(*) n FROM transactions WHERE external_id IN ('p1','p2','p3')") as any).n).toBe(3);
    expect((get("SELECT COUNT(*) n FROM (SELECT external_id FROM transactions WHERE external_id IS NOT NULL GROUP BY account_id, external_id HAVING COUNT(*) > 1)") as any).n).toBe(0);
  });
  it('an expired lease from a crashed run does not block syncing forever', async () => {
    run('UPDATE bank_links SET lease_token=?, lease_until=? WHERE id=?', 'dead', Date.now() - 1, linkId);
    aggData = { accounts: [acct([], 1_110)] }; await expect(syncLink(c, linkId)).resolves.toBeTruthy();
    run('UPDATE bank_links SET lease_token=?, lease_until=? WHERE id=?', 'live', Date.now() + LEASE_MS, linkId); await expect(syncLink(c, linkId)).rejects.toMatchObject({ status: 409 });
  });
});

describe('failures, bad data and retries', () => {
  it('counts malformed entries separately and still imports the good ones', async () => {
    const n0 = count();
    aggData = { accounts: [acct([t('', 1), t('x'.repeat(129), 1), t(7 as any, 1), t('m1', 1.5), t('m2', 'abc' as any), t('m3', 5, '2026-13-45'), t('m4', 5, 'yesterday'), null as any, t('ok1', 40)], 1_150)] };
    const r = await syncLink(c, linkId); expect(r).toMatchObject({ new_transactions: 1, malformed: 8, rejected: 0 }); expect(count() - n0).toBe(1);
    expect(get('SELECT status,malformed FROM sync_runs WHERE id=?', r.run_id)).toMatchObject({ status: 'PARTIAL', malformed: 8 });
  });
  it('a transaction the database refuses is counted as rejected, leaves no half-imported row, and imports on retry once the cause is gone', async () => {
    run("UPDATE bank_links SET sync_cursor='2026-10-01' WHERE id=?", linkId);
    aggData = { accounts: [acct([t('r1', 100, '2026-10-20'), t('r2', 5, '2026-10-21')], 1_160)] };
    run("CREATE TRIGGER refuse_r1 BEFORE INSERT ON transactions WHEN NEW.external_id='r1' BEGIN SELECT RAISE(ABORT, 'refused by constraint'); END");
    const r = await syncLink(c, linkId); expect(r).toMatchObject({ rejected: 1, new_transactions: 1 }); expect(r.problems[0]).toMatch(/r1.*refused/);
    expect(get("SELECT 1 x FROM transactions WHERE external_id='r1'")).toBeUndefined(); expect(get("SELECT 1 x FROM aa_imports WHERE external_id='r1'")).toBeUndefined();   // the ledger row rolled back with it
    expect(get("SELECT 1 x FROM transactions WHERE external_id='r2'")).toBeTruthy();
    expect(get('SELECT sync_cursor c FROM bank_links WHERE id=?', linkId)!.c).toBe('2026-10-01');   // the cursor did not move past data that was not accepted
    expect(get('SELECT status,rejected FROM sync_runs WHERE id=?', r.run_id)).toMatchObject({ status: 'PARTIAL', rejected: 1 });
    run('DROP TRIGGER refuse_r1');
    const retry = await syncLink(c, linkId); expect(retry).toMatchObject({ new_transactions: 1, rejected: 0, already_imported: expect.any(Number) }); expect(get("SELECT 1 x FROM transactions WHERE external_id='r1'")).toBeTruthy();
    expect(get('SELECT sync_cursor c FROM bank_links WHERE id=?', linkId)!.c).toBe('2026-10-21');
  });
  it('a failed fetch records a FAILED run, releases the lease, and a retry succeeds', async () => {
    failFetch = new Error('upstream exploded'); const n0 = count();
    await expect(syncLink(c, linkId)).rejects.toThrow(/upstream exploded/); expect(count()).toBe(n0);
    const run1 = get("SELECT status,error FROM sync_runs ORDER BY id DESC LIMIT 1")!; expect(run1).toMatchObject({ status: 'FAILED' }); expect(run1.error).toMatch(/upstream/);
    expect(get('SELECT lease_token t FROM bank_links WHERE id=?', linkId)!.t).toBeNull();
    failFetch = null; aggData = { accounts: [acct([t('f1', 5)], 1_155)] }; expect(await syncLink(c, linkId)).toMatchObject({ new_transactions: 1 });
  });
  it('rejects an unreadable aggregator response without touching the ledger', async () => {
    aggData = { nope: true }; const n0 = count(); await expect(syncLink(c, linkId)).rejects.toMatchObject({ status: 502 }); expect(count()).toBe(n0);
  });
});

describe('cursor and window', () => {
  it('after a clean sync the next fetch asks only for the cursor minus a 3-day overlap, and the overlap does not duplicate', async () => {
    aggData = { accounts: [acct([t('w1', 1, '2026-11-10'), t('w2', 1, '2026-11-12')], 1_157)] }; await syncLink(c, linkId);
    expect(get('SELECT sync_cursor c FROM bank_links WHERE id=?', linkId)!.c).toBe('2026-11-12');
    const n0 = count(); calls.length = 0; expect(await syncLink(c, linkId)).toMatchObject({ new_transactions: 0, already_imported: 2 });
    expect(calls.find((x) => x.path.endsWith('/fetch'))!.o.body).toEqual({ from: '2026-11-09' }); expect(count()).toBe(n0);
  });
  it('every sync, scheduled or not, is on record with counts and its trigger', async () => {
    run("UPDATE bank_links SET last_sync_at='2000-01-01'"); await syncStaleLinks(1); const runs = all('SELECT trigger,status FROM sync_runs'); expect(runs.length).toBeGreaterThan(8); expect(runs.some((x) => x.trigger === 'scheduler')).toBe(true); expect(runs.some((x) => x.status === 'FAILED')).toBe(true);
  });
});
