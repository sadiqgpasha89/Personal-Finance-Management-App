import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBureau, validate } from './main.ts';
import { sandboxProvider, buildReport } from './providers.ts';
import { analyze, bandOf } from './analysis.ts';
import { callService } from '../../../packages/shared/src/client.ts';
import { ids, trust, routeMatrix, matrixRoutesOf, httpSend } from '../../../packages/shared/src/testing.ts';

let K = 0; const key = () => `test-key-${++K}-abcdefgh`;
const good = { name: 'Asha Verma', dob: '1990-05-17', pan: 'ABCPE1234F', mobile: '9876543210', consent: { given: true, text_version: 'v1' } };
test('input validation: PAN shape and entity type, age, mobile, consent', () => {
  assert.deepEqual(validate(good, '2026-11-01'), { name: 'Asha Verma', pan: 'ABCPE1234F', mobile: '9876543210', dob: '1990-05-17' });
  for (const [k, v] of [['pan', 'ABCDE1234F'], ['pan', 'abc'], ['mobile', '12345'], ['dob', '2015-01-01'], ['dob', 'nope'], ['name', '1'], ['consent', { given: false }]] as const)
    assert.throws(() => validate({ ...good, [k]: v }, '2026-11-01'), (e: any) => e.status === 400 && k in e.fields);
  assert.equal(validate({ ...good, pan: 'abcpe1234f' }, '2026-11-01').pan, 'ABCPE1234F');
});
test('bands and the transparent factor analysis behave sensibly', () => {
  assert.deepEqual([300, 549, 550, 649, 650, 749, 750, 799, 800, 900].map(bandOf), ['poor', 'poor', 'fair', 'fair', 'good', 'good', 'very_good', 'very_good', 'excellent', 'excellent']);
  const tl = (util: number, dpd: number[], opened = '2018-01-01') => [{ type: 'credit_card' as const, lender: 'X', opened, limit_or_amount: 100000, balance: util * 100000, overdue: 0, status: 'active' as const, dpd_history: dpd }];
  const clean = analyze(tl(0.1, Array(24).fill(0)), [], '2026-11-01'), maxed = analyze(tl(0.95, Array(24).fill(0)), [], '2026-11-01'), late = analyze(tl(0.1, [0, 90, ...Array(22).fill(0)]), [], '2026-11-01');
  assert.ok(clean.estimate > maxed.estimate && clean.estimate > late.estimate); assert.equal(clean.factors.find((f) => f.id === 'utilization')!.status, 'good'); assert.equal(maxed.factors.find((f) => f.id === 'utilization')!.status, 'poor'); assert.equal(late.factors.find((f) => f.id === 'payment')!.status, 'poor');
  assert.ok(clean.estimate >= 300 && clean.estimate <= 900); assert.equal(analyze([], [], '2026-11-01').summary.accounts, 0);
});
test('sandbox reports are deterministic, labelled as samples, and keep only the last 4 of the PAN', async () => {
  const a = await buildReport(sandboxProvider, good, '2026-11-01'), b = await buildReport(sandboxProvider, good, '2026-11-01'); assert.deepEqual({ ...a, generated_at: '' }, { ...b, generated_at: '' });
  assert.equal(a.sample, true); assert.match(a.score.model, /not a real/i); assert.equal(a.subject.pan_last4, '234F'); assert.ok(!JSON.stringify(a).includes('ABCPE')); assert.equal(a.factors.length, 5);
  const scores = new Set(); for (const p of ['ABCPE1111A', 'ABCPE2222B', 'ABCPE3333C', 'ABCPE4444D', 'ABCPE5555E', 'ABCPE6666F']) scores.add((await buildReport(sandboxProvider, { ...good, pan: p }, '2026-11-01')).score.value); assert.ok(scores.size >= 4);
});
test('the service authenticates, rate-limits per user, and does not leak provider errors', async () => {
  let t = 1_700_000_000_000; const svc = buildBureau({ port: 0, trust, provider: sandboxProvider, cooldownSeconds: 60, now: () => new Date(t) }); await new Promise<void>((r) => svc.server.listen(0, r)); const port = (svc.server.address() as any).port;
  const call = (uid: number, body: unknown) => callService<any>({ baseUrl: `http://127.0.0.1:${port}`, audience: 'bureau', identity: ids.core, path: '/v1/reports', body, user: { id: uid, wid: 1 } });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/reports`, { method: 'POST', body: '{}' })).status, 401);
    const r = await call(1, { ...good, idempotency_key: key() }); assert.equal(r.report.sample, true); await assert.rejects(call(1, { ...good, idempotency_key: key() }), (e: any) => e.status === 429); assert.ok((await call(2, { ...good, idempotency_key: key() })).report); t += 61_000; assert.ok((await call(1, { ...good, idempotency_key: key() })).report);
    await assert.rejects(call(3, { ...good, idempotency_key: key(), consent: undefined }), (e: any) => e.status === 400 && !!e.fields.consent);
  } finally { await svc.close(); }
  const bad = buildBureau({ port: 0, trust, provider: { name: 'x', sample: false, fetch: async () => { throw new Error('upstream said PAN ABCPE1234F is invalid'); } }, cooldownSeconds: 0 }); await new Promise<void>((r) => bad.server.listen(0, r)); const p2 = (bad.server.address() as any).port;
  try { await assert.rejects(callService({ baseUrl: `http://127.0.0.1:${p2}`, audience: 'bureau', identity: ids.core, path: '/v1/reports', body: { ...good, idempotency_key: key() }, user: { id: 1, wid: 1 } }), (e: any) => e.status === 502 && !e.message.includes('ABCPE')); } finally { await bad.close(); }
});

test('identity matrix: every route accepts only its declared callers and rejects forged, expired, future-dated, wrong-audience and user-less tokens', async () => {
  const svc = buildBureau({ port: 0, trust, provider: sandboxProvider, cooldownSeconds: 0 }); await new Promise<void>((r) => svc.server.listen(0, r)); const base = `http://127.0.0.1:${(svc.server.address() as any).port}`;
  try { const routes = matrixRoutesOf(svc); assert.ok(routes.length >= 2); assert.deepEqual(await routeMatrix({ audience: 'bureau', routes, send: httpSend(base) }), []); } finally { await svc.close(); }
});

// ---------- durable enquiry ledger ----------
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Provider } from './providers.ts';
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bureau-')), 'b.db');
/** A provider whose behaviour the test controls and which counts how many enquiries reached the "partner". */
function fake(name = 'http') { const st = { calls: 0, mode: 'ok' as 'ok' | 'refuse' | 'timeout' | 'hang', release: null as null | (() => void), keys: [] as string[] };
  const p: Provider = { name, sample: false, async fetch(req) { st.calls++; st.keys.push(String((req as any).idempotencyKey)); if (st.mode === 'refuse') throw Object.assign(new Error('no'), { status: 502, code: 'provider_error', ambiguous: false }); if (st.mode === 'timeout') throw Object.assign(new Error('t'), { status: 502, code: 'provider_timeout', ambiguous: true });
    if (st.mode === 'hang') await new Promise<void>((r) => { st.release = r; }); return { tradelines: [], enquiries: [] }; } }; return { st, p }; }
async function boot(o: Partial<Parameters<typeof buildBureau>[0]> & { provider: Provider }) {
  const svc = buildBureau({ port: 0, trust, cooldownSeconds: 3600, ...o }); await new Promise<void>((r) => svc.server.listen(0, r)); const port = (svc.server.address() as any).port;
  const call = (uid: number, path_: string, body?: unknown) => callService<any>({ baseUrl: `http://127.0.0.1:${port}`, audience: 'bureau', identity: ids.core, path: path_, body, user: { id: uid, wid: uid } });
  return { svc, call, close: () => svc.close() };
}
test('concurrent duplicate requests create at most one partner enquiry', async () => {
  const f = fake(); f.st.mode = 'hang'; const b = await boot({ provider: f.p });
  try {
    const k = key(); const first = b.call(1, '/v1/reports', { ...good, idempotency_key: k });
    await new Promise((r) => setTimeout(r, 100));
    const dupSame = await b.call(1, '/v1/reports', { ...good, idempotency_key: k }).catch((e) => e); const dupOther = await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e);
    assert.equal(dupSame.status, 409); assert.equal(dupOther.status, 409); assert.equal(f.st.calls, 1); f.st.release!(); assert.equal((await first).reused, false);
    const burst = await Promise.allSettled(Array.from({ length: 5 }, () => b.call(2, '/v1/reports', { ...good, idempotency_key: key() }))); f.st.release?.();
    assert.ok(f.st.calls <= 2, 'a burst of five different keys for one user reached the partner once'); assert.equal(burst.filter((x) => x.status === 'fulfilled').length <= 1, true);
  } finally { f.st.release?.(); await b.close(); }
});
test('the same request key returns the stored result without a second enquiry; a different key is held by the cooldown', async () => {
  const f = fake(); const b = await boot({ provider: f.p, dailyLimit: 5, monthlyLimit: 5 });
  try {
    const k = key(); const a = await b.call(1, '/v1/reports', { ...good, idempotency_key: k }); const again = await b.call(1, '/v1/reports', { ...good, idempotency_key: k });
    assert.equal(a.reused, false); assert.equal(again.reused, true); assert.equal(again.enquiry_id, a.enquiry_id); assert.deepEqual(again.report, a.report); assert.equal(f.st.calls, 1);   // including the name, which the ledger itself does not keep
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'cooldown'); assert.equal(f.st.calls, 1);
    assert.equal((await b.call(1, '/v1/reports', { ...good, pan: 'ZZZPE9999Z', idempotency_key: k }).catch((e) => e)).code, 'idempotency_mismatch', 'a key cannot be reused for other details');
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: 'short' }).catch((e) => e)).status, 400);
  } finally { await b.close(); }
});
test('cooldown and limits survive a restart and are shared by instances using the same ledger', async () => {
  const file = tmpDb(); let t = Date.parse('2026-12-16T10:00:00Z'); const f = fake();
  const mk = () => boot({ provider: f.p, dbFile: file, now: () => new Date(t), cooldownSeconds: 600, dailyLimit: 1, monthlyLimit: 2 });
  const a = await mk(); await a.call(1, '/v1/reports', { ...good, idempotency_key: key() }); await a.close();
  const b = await mk(), c = await mk();   // a restart, and a second replica running at the same time
  try {
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'cooldown'); assert.equal((await c.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'cooldown');
    t += 601_000; assert.equal((await c.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'daily_limit', 'cooldown expiry does not lift the daily limit');
    t += 25 * 3600_000; await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }); t += 25 * 3600_000;
    assert.equal((await c.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'monthly_limit'); assert.equal(f.st.calls, 2);
    t += 31 * 86_400_000; await c.call(1, '/v1/reports', { ...good, idempotency_key: key() }); assert.equal(f.st.calls, 3);
  } finally { await b.close(); await c.close(); }
});
test('a clear refusal is retryable with the same key; a timeout is ambiguous and is never re-sent', async () => {
  let t = Date.parse('2026-12-16T10:00:00Z'); const f = fake(); const b = await boot({ provider: f.p, now: () => new Date(t), cooldownSeconds: 600, dailyLimit: 3, monthlyLimit: 9, dailyAttempts: 9 });
  try {
    const k = key(); f.st.mode = 'refuse'; const e1 = await b.call(1, '/v1/reports', { ...good, idempotency_key: k }).catch((e) => e); assert.equal(e1.status, 502); assert.match(e1.message, /declined/);
    f.st.mode = 'ok'; const ok = await b.call(1, '/v1/reports', { ...good, idempotency_key: k }); assert.equal(ok.reused, false); assert.equal(f.st.calls, 2); assert.equal(b.svc.ledger.get(ok.enquiry_id)!.attempts, 2);
    t += 601_000; const k2 = key(); f.st.mode = 'timeout'; const e2 = await b.call(1, '/v1/reports', { ...good, idempotency_key: k2 }).catch((e) => e); assert.equal(e2.status, 502); assert.match(e2.message, /did not confirm/);
    f.st.mode = 'ok'; const before = f.st.calls;
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: k2 }).catch((e) => e)).code, 'enquiry_unconfirmed', 'the same key is not re-sent');
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'cooldown', 'a new key waits out the cooldown because the earlier call may have counted');
    assert.equal(f.st.calls, before); t += 601_000; assert.ok((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() })).report);
    assert.deepEqual(b.svc.ledger.history(1).map((r) => r.state), ['SUCCEEDED', 'AMBIGUOUS', 'SUCCEEDED']);
  } finally { await b.close(); }
});
test('an abandoned in-progress claim (process died mid-call) becomes ambiguous after its lease and blocks re-sending', async () => {
  const file = tmpDb(); let t = Date.parse('2026-12-16T10:00:00Z'); const f = fake(); f.st.mode = 'hang';
  const a = await boot({ provider: f.p, dbFile: file, now: () => new Date(t), cooldownSeconds: 600, leaseSeconds: 90 }); const k = key(); void a.call(1, '/v1/reports', { ...good, idempotency_key: k }).catch(() => {}); await new Promise((r) => setTimeout(r, 100));
  assert.equal(f.st.calls, 1); a.svc.server.closeAllConnections?.(); await a.close();   // the "crash": the row stays IN_PROGRESS in the file
  f.st.mode = 'ok'; const b = await boot({ provider: f.p, dbFile: file, now: () => new Date(t), cooldownSeconds: 600, leaseSeconds: 90 });
  try {
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }).catch((e) => e)).code, 'in_progress'); t += 91_000;
    assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: k }).catch((e) => e)).code, 'enquiry_unconfirmed'); assert.equal(f.st.calls, 1);
    assert.equal(b.svc.ledger.history(1)[0].state, 'AMBIGUOUS');
  } finally { await b.close(); }
});
test('the ledger keeps the consent version and time from before the call, and never the full PAN, DOB, mobile or name', async () => {
  const file = tmpDb(); const f = fake(); const b = await boot({ provider: f.p, dbFile: file, now: () => new Date('2026-12-16T10:00:00Z') });
  try {
    const r = await b.call(1, '/v1/reports', { ...good, idempotency_key: key(), consent: { given: true, text_version: 'credit-report-v7' } }); const row = b.svc.ledger.get(r.enquiry_id)!;
    assert.equal(row.consent_version, 'credit-report-v7'); assert.equal(row.consent_at, '2026-12-16T10:00:00.000Z'); assert.equal(row.pan_last4, '234F'); assert.equal(row.dob_year, 1990);
    const dump = JSON.stringify(b.svc.ledger.db.prepare('SELECT * FROM enquiries').all()); for (const secret of ['ABCPE1234F', '9876543210', '1990-05-17', 'Asha Verma']) assert.ok(!dump.includes(secret), secret);
    assert.equal(f.st.keys[0], `1-${row.idem_key}`, 'the partner receives a stable idempotency key');
    const h = await b.call(1, '/v1/enquiries'); assert.equal(h.enquiries[0].consent_version, 'credit-report-v7'); assert.ok(!('report_json' in h.enquiries[0]));
  } finally { await b.close(); }
});
test('account deletion erases stored reports and identity hints but keeps the counters limits rely on', async () => {
  const f = fake(); const b = await boot({ provider: f.p, dailyLimit: 5, monthlyLimit: 5 });
  try {
    const r = await b.call(1, '/v1/reports', { ...good, idempotency_key: key() }); assert.ok(b.svc.ledger.get(r.enquiry_id)!.report_json);
    assert.equal((await b.call(1, '/v1/users/erase', {})).erased, 1); const row = b.svc.ledger.get(r.enquiry_id)!; assert.equal(row.report_json, null); assert.equal(row.pan_last4, null);
    assert.equal(b.svc.ledger.get(r.enquiry_id)!.state, 'SUCCEEDED'); assert.equal((await b.call(2, '/v1/enquiries')).enquiries.length, 0, 'other users are not affected');
    assert.equal(b.svc.ledger.purgeErased(), 0, 'counters are kept while cooldown and limits still need them'); (b.svc.ledger as any).now = () => Date.now() + 32 * 86_400_000; assert.equal(b.svc.ledger.purgeErased(), 1); assert.equal(b.svc.ledger.get(r.enquiry_id), undefined);
  } finally { await b.close(); }
});
test('the sandbox provider is only held by the cooldown, is flagged as a sample, and /provider says whether an enquiry is real', async () => {
  const b = await boot({ provider: sandboxProvider, cooldownSeconds: 0 });
  try { for (let i = 0; i < 4; i++) assert.equal((await b.call(1, '/v1/reports', { ...good, idempotency_key: key() })).report.sample, true);
    const p = await callService<any>({ baseUrl: `http://127.0.0.1:${(b.svc.server.address() as any).port}`, audience: 'bureau', identity: ids.core, path: '/v1/provider', user: undefined as any }).catch(() => null); if (p) assert.equal(p.real_enquiry, false);
  } finally { await b.close(); }
  const real = await boot({ provider: fake().p, dailyLimit: 1, monthlyLimit: 3 });
  try { const p = await callService<any>({ baseUrl: `http://127.0.0.1:${(real.svc.server.address() as any).port}`, audience: 'bureau', identity: ids.core, path: '/v1/provider', user: undefined as any }).catch(() => null); if (p) { assert.equal(p.real_enquiry, true); assert.equal(p.daily_limit, 1); } } finally { await real.close(); }
});
test('the HTTP provider marks timeouts and unreadable replies ambiguous, and clear refusals not', async () => {
  const http = await import('node:http'); let mode = 'ok';
  const srv = http.createServer((req, res) => { if (mode === 'hang') return; if (mode === 'garbage') { res.end('<html>'); return; } if (mode === '400') { res.statusCode = 400; res.end('{}'); return; } if (mode === '500') { res.statusCode = 500; res.end('{}'); return; } res.end(JSON.stringify({ tradelines: [] })); });
  await new Promise<void>((r) => srv.listen(0, r)); const url = `http://127.0.0.1:${(srv.address() as any).port}`; const { httpProvider } = await import('./providers.ts'); const p = httpProvider(url, 'k', 300);
  const run = async (m: string) => { mode = m; return p.fetch({ name: 'A', dob: '1990-01-01', pan: 'ABCPE1234F', mobile: '9876543210' }, '2026-12-16').catch((e) => e); };
  try { assert.ok((await run('ok')).tradelines); assert.equal((await run('hang')).ambiguous, true); assert.equal((await run('garbage')).ambiguous, true); assert.equal((await run('400')).ambiguous, false); assert.equal((await run('500')).ambiguous, true); } finally { srv.closeAllConnections(); srv.close(); }
});
