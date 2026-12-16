import { describe, it, expect, beforeAll, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
const calls: any[] = []; let bureauFail: any = null; let seenConsent: any = null; let aggData: any = { accounts: [] };
vi.mock('./integrations/services', async (orig) => { const m: any = await orig(); return { ...m, call: async (svc: string, path: string, o: any) => { calls.push({ svc, path, o });
  if (path === '/v1/consents' && o?.body) return { id: 'agg-1', approval_url: 'http://x/approve' }; if (path.endsWith('/fetch')) return aggData; if (path.startsWith('/v1/consents/')) return { status: 'ACTIVE', expires_at: '2027-01-01' };
  if (path === '/v1/reports' && bureauFail) { seenConsent = (await import('./db')).get("SELECT outcome FROM credit_consents WHERE idempotency_key=?", o.body.idempotency_key); throw bureauFail; } if (path === '/v1/reports') return { enquiry_id: 41, reused: false, report: { provider: 'sandbox', sample: true, subject: { pan_last4: '234F' }, score: { value: 712, band: 'good', model: 'x' }, factors: [], summary: { utilization: 0.2 }, tradelines: [], enquiries: [] } }; return {}; } }; });
import { all, get, run } from './db';
import { createUser, Ctx } from './auth';
import * as S from './service';
import { startLink, syncLink } from './connections';
import { fetchReport, creditOverview, deleteReports } from './credit';
import { handleInternal, INTERNAL_ROUTES, authorizeInternal } from './internal';
import { setServiceAuth } from './integrations/services';
import { signToken } from '../../../packages/shared/src/svcauth';
import { craftToken, ids, trust, routeMatrix } from '../../../packages/shared/src/testing';
setServiceAuth(ids.core, trust);  // core signs as 'core' and trusts the public keys of the other services

let c: Ctx;
beforeAll(() => { const a = createUser('i@example.test', 'Ira', 'correct-horse-9'); c = { userId: a.uid, wid: a.wid, email: 'i@example.test', name: 'Ira', base: 'INR', startDay: 1, privacy: false, role: 'owner' }; run("UPDATE workspaces SET base_currency='INR' WHERE id=?", c.wid); });
const acct = (txns: any[], balance: number) => ({ fip_id: 'HDFC-FIP', fip_name: 'HDFC Bank', link_ref: 'ref1', masked_acc: 'XXXX1234', kind: 'savings', currency: 'INR', balance, opening_balance: balance - txns.reduce((s, t) => s + t.amount, 0), txns });
const t = (id: string, amount: number, narration: string, mode = 'OTHERS') => ({ txn_id: id, date: '2026-10-05', amount, mode, narration, balance: null, reference: null });

describe('bank links (Account Aggregator) in core', () => {
  it('links, creates accounts with an opening balance that reconciles, tags UPI, and never double-imports', async () => {
    await startLink(c, { mobile: '9876543210', aa_handle: 'anumati' }); expect(calls[0].o.body.redirect_url).toMatch(/\/connections$/); expect(calls[0].o.user).toEqual({ id: c.userId, wid: c.wid });
    const id = get('SELECT id FROM bank_links')!.id; expect(get('SELECT mobile_masked m FROM bank_links')!.m).toBe('98XXXXXX10');
    aggData = { accounts: [acct([t('a1', 5_000_000, 'SALARY'), t('a2', -45000, 'UPI/412345678901/Zomato/zomato@icici/Order', 'UPI')], 4_955_000 + 100_000)] };
    const r = await syncLink(c, id); expect(r).toMatchObject({ created_accounts: 1, new_transactions: 2, drift_notes: [] });
    const a = S.accountsWithBalance(c).find((x) => x.name.startsWith('HDFC'))!; expect(a.balance).toBe(5_055_000); expect(a.currency).toBe('INR');
    expect(get("SELECT payment_method pm, merchant FROM transactions WHERE external_id='a2'")).toMatchObject({ pm: 'upi', merchant: 'Zomato' });
    expect((await syncLink(c, id))).toMatchObject({ new_transactions: 0, already_imported: 2 });
    aggData = { accounts: [acct([t('a1', 5_000_000, 'SALARY'), t('a2', -45000, 'UPI/412345678901/Zomato/zomato@icici/Order', 'UPI'), t('a3', -1000, 'ATM', 'ATM')], 5_054_000)] };
    expect(await syncLink(c, id)).toMatchObject({ new_transactions: 1, created_accounts: 0 }); expect(S.accountsWithBalance(c).find((x) => x.name.startsWith('HDFC'))!.balance).toBe(5_054_000);
  });
  it('flags when the ledger and the bank disagree', async () => {
    const id = get('SELECT id FROM bank_links')!.id; aggData = { accounts: [acct([], 9_999_999)] }; const r = await syncLink(c, id); expect(r.drift_notes[0]).toMatch(/HDFC Bank: Ledgerly shows .* but the bank reports/);
  });
});
describe('credit reports in core', () => {
  it('records consent before calling the bureau, links it to the outcome, and a retry with the same key never makes a second enquiry', async () => {
    const { ServiceError } = await import('./integrations/services'); const b = { name: 'Ira', dob: '1990-01-01', pan: 'ABCPE1234F', mobile: '9876543210', consent: true as const };
    bureauFail = new ServiceError(502, 'provider_error', 'declined'); await expect(fetchReport(c, { ...b, idempotencyKey: 'key-failure-1' })).rejects.toThrow();
    expect(seenConsent.outcome).toBe('requested'); expect(get('SELECT outcome FROM credit_consents WHERE idempotency_key=?', 'key-failure-1')!.outcome).toBe('failed:provider_error'); bureauFail = null;
    const n0 = calls.filter((x) => x.path === '/v1/reports').length; const id1 = await fetchReport(c, { ...b, idempotencyKey: 'key-failure-1' }); const id2 = await fetchReport(c, { ...b, idempotencyKey: 'key-failure-1' });
    expect(id2).toBe(id1); expect(calls.filter((x) => x.path === '/v1/reports').length - n0).toBe(1);
    expect(get('SELECT outcome,report_id,bureau_enquiry_id FROM credit_consents WHERE idempotency_key=?', 'key-failure-1')).toMatchObject({ outcome: 'fetched', report_id: id1, bureau_enquiry_id: 41 }); expect(get('SELECT COUNT(*) n FROM credit_consents WHERE idempotency_key=?', 'key-failure-1')!.n).toBe(1);
    await deleteReports(c); (await import('./db')).run('DELETE FROM credit_consents');   // leave the shared database as the next test expects it
  });
  it('needs consent, stores the score and only the last 4 of the PAN, records the consent, and can be deleted', async () => {
    await expect(fetchReport(c, { name: 'Ira', dob: '1990-01-01', pan: 'ABCPE1234F', mobile: '9876543210', consent: false })).rejects.toThrow(/Consent/);
    await fetchReport(c, { name: 'Ira', dob: '1990-01-01', pan: 'ABCPE1234F', mobile: '9876543210', consent: true });
    const sent = calls.filter((x) => x.path === '/v1/reports').at(-1)!.o.body; expect(sent.pan).toBe('ABCPE1234F'); expect(sent.consent).toMatchObject({ given: true });
    expect(JSON.stringify(all('SELECT * FROM credit_reports'))).not.toContain('ABCPE'); expect(get('SELECT COUNT(*) n FROM credit_consents')!.n).toBe(1);
    const o = creditOverview(c); expect(o.latest.score.value).toBe(712); expect(o.history).toHaveLength(1); await deleteReports(c); expect(creditOverview(c).latest).toBeNull(); expect(calls.some((x) => x.path === '/v1/users/erase')).toBe(true);
  });
});
describe('internal API', () => {
  const req = (path: string, token: string | null, body?: unknown, method = body ? 'POST' : 'GET') => handleInternal(new Request('http://x' + path, { method, headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }), path);
  const tok = (o: { aud?: string; sub?: number; wid?: number } = {}) => signToken(ids.assistant, { aud: 'core', sub: c.userId, wid: c.wid, ...o });
  const schedulerTok = () => signToken(ids.scheduler, { aud: 'core' });
  it('rejects missing, wrongly-addressed and forged tokens', async () => {
    expect((await req('/internal/tools', null)).status).toBe(401); expect((await req('/internal/tools', tok({ aud: 'bureau' }))).status).toBe(401); expect((await req('/internal/tools', 'garbage.token')).status).toBe(401);
  });
  it('serves tools for the user named in the token, and nothing for other users', async () => {
    expect(((await (await req('/internal/tools', tok())).json()) as any).tools.length).toBeGreaterThan(12);
    const r: any = await (await req('/internal/tools/run', tok(), { name: 'account_balances', input: {} })).json(); expect(r.ok).toBe(true); expect(r.result.accounts.length).toBeGreaterThan(0);
    expect((await req('/internal/tools/run', tok({ sub: 9999 }), { name: 'account_balances' })).status).toBe(404); expect((await req('/internal/tools/run', tok(), { name: 'drop_tables' })).status).toBe(400);
    const e: any = await (await req('/internal/entities', tok())).json(); expect(e.categories).toContain('Dining'); expect(e.first_name).toBe('Ira');
  });
  it('only the scheduler may run jobs, and the assistant cannot pose as it', async () => {
    expect((await req('/internal/jobs/run-due', tok(), {})).status).toBe(403);                              // assistant, validly signed as itself
    const r = await req('/internal/jobs/run-due', schedulerTok(), {}); expect(r.status).toBe(200); expect(((await r.json()) as any).goals).toBeDefined();
    const now = Math.floor(Date.now() / 1000); const forged = craftToken(ids.assistant, { iss: 'scheduler', aud: 'core', iat: now, exp: now + 60, jti: 'forged-jti-1' });  // the assistant's key, claiming to be the scheduler
    expect((await req('/internal/jobs/run-due', forged, {})).status).toBe(401);
    expect((await req('/internal/jobs/run-due', signToken(ids.scheduler, { aud: 'core', sub: c.userId, wid: c.wid }), {})).status).toBe(403);   // the scheduler acts as a service, never for a user
    expect((await req('/internal/tools', schedulerTok())).status).toBe(403);                               // and the scheduler cannot use the assistant's tools
    expect((await req('/internal/tools', signToken(ids.bureau, { aud: 'core', sub: c.userId, wid: c.wid }))).status).toBe(403);
  });
  it('central authorization: every internal route has callers declared, and the identity matrix holds for all of them', async () => {
    expect(INTERNAL_ROUTES.length).toBeGreaterThanOrEqual(4); for (const r of INTERNAL_ROUTES) expect(r.callers.length, r.path).toBeGreaterThan(0);
    expect(authorizeInternal({ iss: 'assistant', aud: 'core', iat: 1, exp: 2, jti: 'x' }, { callers: ['assistant'], user: true })).toMatchObject({ ok: false, status: 401 });
    const bad = await routeMatrix({ audience: 'core', routes: INTERNAL_ROUTES, strictNoUser: true, send: async (r, token) => (await req(r.path, token, r.method === 'POST' ? { name: 'account_balances', input: {} } : undefined, r.method)).status });
    expect(bad).toEqual([]);
    expect((await req('/internal/unlisted', tok())).status).toBe(404);   // a path that is not in the table is unreachable for every service
  });
});
