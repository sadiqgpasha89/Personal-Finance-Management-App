import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
// A stand-in for the aggregator that behaves like the real one: the consent is REVOKED only when the AA confirms it.
const calls: { path: string; method?: string }[] = [];
const agg = { status: 'ACTIVE', remote_status: 'ACTIVE', deleteMode: 'confirm' as 'confirm' | 'unconfirmed' | 'timeout' | 'error500', attempts: 0, data: { accounts: [] as any[] }, reachable: true, override: null as any };
const view = () => ({ id: 'agg-1', status: agg.status, remote_status: agg.remote_status, revoke_attempts: agg.attempts, last_error: agg.status === 'REVOCATION_FAILED' ? 'aa_error: unavailable' : null, expires_at: '2027-01-01', remote_revoked: agg.status === 'REVOKED' });
vi.mock('./integrations/services', async (orig) => { const m: any = await orig(); return { ...m, call: async (svc: string, path: string, o: any) => {
  calls.push({ path, method: o?.method });
  if (!agg.reachable) throw new m.ServiceError(503, 'unreachable', 'aggregator is down');
  if (path === '/v1/consents' && o?.body) return { id: 'agg-1', approval_url: 'http://x/approve' };
  if (path.endsWith('/fetch')) { if (agg.status !== 'ACTIVE') throw new m.ServiceError(409, 'consent_not_active', 'Consent is not active'); return agg.data; }
  if (path.startsWith('/v1/consents/') && o?.method === 'DELETE') {
    agg.attempts++; if (agg.override) return agg.override;
    if (agg.deleteMode === 'timeout') { agg.status = 'REVOCATION_FAILED'; throw new m.ServiceError(502, 'timeout', 'The operation timed out'); }
    if (agg.deleteMode === 'error500') { agg.status = 'REVOCATION_FAILED'; throw new m.ServiceError(500, 'aa_error', 'Bearer abc123secret failed'); }
    if (agg.deleteMode === 'unconfirmed') { agg.status = 'REVOKE_PENDING'; return view(); }
    agg.status = 'REVOKED'; agg.remote_status = 'REVOKED'; return view();
  }
  if (path.startsWith('/v1/consents/')) return view();
  return {}; } }; });
import { all, get, run } from './db';
import { createUser, Ctx } from './auth';
import { startLink, syncLink, unlink, reconcile, reconcileAll, listLinks, syncStaleLinks } from './connections';
import { setServiceAuth } from './integrations/services';
import { ids, trust } from '../../../packages/shared/src/testing';
setServiceAuth(ids.core, trust);

let c: Ctx; let id: number;
const state = () => get('SELECT status, revocation_error e, revoke_attempts n, remote_status r FROM bank_links WHERE id=?', id)!;
const fetchCalls = () => calls.filter((x) => x.path.endsWith('/fetch')).length;
beforeAll(() => { const a = createUser('rv@example.test', 'Rao', 'correct-horse-9'); c = { userId: a.uid, wid: a.wid, email: 'rv@example.test', name: 'Rao', base: 'INR', startDay: 1, privacy: false, role: 'owner' }; });
beforeEach(async () => {
  calls.length = 0; Object.assign(agg, { status: 'ACTIVE', remote_status: 'ACTIVE', deleteMode: 'confirm', attempts: 0, reachable: true, override: null });
  run('DELETE FROM bank_links'); run('DELETE FROM notifications'); await startLink(c, { mobile: '9876543210', aa_handle: 'anumati' }); id = get('SELECT id FROM bank_links')!.id; run("UPDATE bank_links SET status='ACTIVE', consent_id='agg-1' WHERE id=?", id);
});

describe('unlinking never claims more than the AA confirmed', () => {
  it('a revoke that times out: the link is not shown as revoked, no further fetch is allowed, the error is kept and the user is told what to do', async () => {
    agg.deleteMode = 'timeout';
    const r = await unlink(c, id); expect(r.status).toBe('REVOCATION_FAILED'); expect(r.action_required).toMatch(/not confirmed/); expect(state().e).toMatch(/timed out/);
    await expect(syncLink(c, id)).rejects.toMatchObject({ status: 409, code: 'link_not_active' }); expect(fetchCalls()).toBe(0);   // blocked locally, the aggregator was never asked
    expect((await syncStaleLinks(0)).synced).toBe(0); expect(fetchCalls()).toBe(0);
    expect(get("SELECT title FROM notifications WHERE workspace_id=?", c.wid)!.title).toMatch(/Action needed/);
    expect(all("SELECT detail FROM audit_log WHERE entity='bank_link' AND action='consent_state'").map((a) => JSON.parse(a.detail).to)).toContain('REVOCATION_FAILED');
    const list: any[] = await listLinks(c); expect(list[0].status).not.toBe('REVOKED'); expect(list[0].status).not.toBe('REVOKED_REMOTE');
  });
  it('an unreachable aggregator is handled the same way, and the stored error never contains a credential', async () => {
    agg.reachable = false; const r = await unlink(c, id); expect(r.status).toBe('REVOCATION_FAILED'); await expect(syncLink(c, id)).rejects.toMatchObject({ status: 409 });
    agg.reachable = true; agg.deleteMode = 'error500'; await unlink(c, id); expect(state().e).not.toMatch(/abc123secret/); expect(state().e).toMatch(/redacted/);
  });
  it('retries and duplicate requests are idempotent: the same state, no extra remote call once confirmed', async () => {
    agg.deleteMode = 'timeout'; await unlink(c, id); await unlink(c, id); expect(state().status).toBe('REVOCATION_FAILED');
    agg.deleteMode = 'confirm'; const ok = await unlink(c, id); expect(ok.status).toBe('REVOKED_REMOTE'); expect(state().e).toBeNull();
    const deletes = calls.filter((x) => x.method === 'DELETE').length; await unlink(c, id); await unlink(c, id); expect(calls.filter((x) => x.method === 'DELETE').length).toBe(deletes);
    await expect(syncLink(c, id)).rejects.toMatchObject({ status: 409 });
  });
  it('a request the AA accepts but does not confirm is REVOKE_PENDING, and only the AA\'s own answer can settle it', async () => {
    agg.deleteMode = 'unconfirmed'; const r = await unlink(c, id); expect(r.status).toBe('REVOKE_PENDING'); expect(r.action_required).toBeTruthy();
    expect((await reconcile(c, id)).status).toBe('REVOKE_PENDING'); expect(state().r).toBe('ACTIVE');   // the AA still says ACTIVE: nothing changes, and it does not go back to ACTIVE either
    agg.status = 'REVOKED'; agg.remote_status = 'REVOKED'; const done = await reconcile(c, id); expect(done.status).toBe('REVOKED_REMOTE'); expect(state().e).toBeNull();
  });
  it('whatever the aggregator answers to a revoke request, REVOKED_REMOTE is reached only from a confirmed REVOKED', async () => {
    const answers: [any, boolean][] = [[{ status: 'ACTIVE' }, false], [{ status: 'REVOKE_PENDING' }, false], [{ status: 'REVOCATION_FAILED' }, false], [{ status: 'PENDING' }, false], [{ status: 'REVOKED', remote_revoked: false }, false], [{}, false], [{ status: 'WEIRD' }, false], [{ status: 'REVOKED', remote_revoked: true }, true]];
    for (const [answer, confirmed] of answers) {
      run("UPDATE bank_links SET status='ACTIVE', revocation_error=NULL WHERE id=?", id); agg.override = answer;
      const r = await unlink(c, id); expect(r.status === 'REVOKED_REMOTE', JSON.stringify(answer)).toBe(confirmed);
      if (!confirmed) await expect(syncLink(c, id), JSON.stringify(answer)).rejects.toMatchObject({ status: 409 });   // and in every unconfirmed case syncing stays blocked
    }
    agg.override = null;
    for (const mode of ['unconfirmed', 'timeout', 'error500'] as const) { run("UPDATE bank_links SET status='ACTIVE' WHERE id=?", id); agg.deleteMode = mode; expect((await unlink(c, id)).status).not.toBe('REVOKED_REMOTE'); }
  });
});

describe('reconciliation and restart', () => {
  it('state survives a restart (it is in the database) and the scheduler settles it with the AA, retrying the withdrawal', async () => {
    agg.deleteMode = 'timeout'; await unlink(c, id); expect(state().status).toBe('REVOCATION_FAILED');
    agg.deleteMode = 'confirm'; const r = await reconcileAll(); expect(r).toMatchObject({ retried: 1, settled: 1 }); expect(state().status).toBe('REVOKED_REMOTE');
    expect(await reconcileAll()).toMatchObject({ retried: 0, settled: 0 });   // settled links are left alone
  });
  it('retries are capped, and an unreachable aggregator leaves the stored state untouched', async () => {
    agg.deleteMode = 'timeout'; await unlink(c, id); agg.attempts = 6; expect((await reconcileAll(6)).retried).toBe(0);
    agg.reachable = false; await reconcileAll(); expect(state().status).toBe('REVOCATION_FAILED');
  });
  it('a consent revoked in the user\'s own AA app is noticed and recorded as revoked at the AA', async () => {
    agg.status = 'REVOKED'; agg.remote_status = 'REVOKED'; expect((await reconcile(c, id)).status).toBe('REVOKED_REMOTE'); await expect(syncLink(c, id)).rejects.toMatchObject({ status: 409 });
  });
  it('an expired consent is recorded as expired and cannot be synced', async () => {
    agg.status = 'EXPIRED'; expect((await reconcile(c, id)).status).toBe('EXPIRED'); await expect(syncLink(c, id)).rejects.toMatchObject({ status: 409 });
  });
  it('an active link still syncs normally', async () => {
    agg.data = { accounts: [] }; await expect(syncLink(c, id)).resolves.toMatchObject({ accounts: 0 });
  });
});
