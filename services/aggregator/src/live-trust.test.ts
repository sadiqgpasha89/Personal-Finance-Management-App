import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { buildAggregator, aaOptionsFromEnv } from './main.ts';
import { Fiu } from './fiu.ts';
import { newRsa, signDetached, kidOf } from './crypto.ts';
import { validateLive, pemBlocks } from './trust.ts';
import { parseNotification, transition } from './notify.ts';
import { trust } from '../../../packages/shared/src/testing.ts';

const CORE = 'https://app.example.test';
const NOW = new Date('2026-12-17T10:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agg-live-'));
const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'live');
const fixture = (n: string) => JSON.parse(fs.readFileSync(path.join(FIX, n), 'utf8'));
/** A self-signed certificate for an AA key, made with openssl so the certificate paths are real. */
function certFor(privatePem: string, days = 30): string {
  const d = tmp(); fs.writeFileSync(path.join(d, 'k.pem'), privatePem);
  const out = execFileSync('openssl', ['req', '-x509', '-key', path.join(d, 'k.pem'), '-subj', '/CN=test-aa', '-days', String(days), '-set_serial', '1'], { encoding: 'utf8' }); fs.rmSync(d, { recursive: true, force: true }); return out;
}
const fiuKey = newRsa(), aaKey = newRsa(), aaKey2 = newRsa();
const good = () => ({ privatePem: fiuKey.privatePem, aaPublicPem: aaKey.publicPem, apiKey: 'partner-key-123', fiuId: 'FIU-REAL-1', aaBaseUrl: 'https://aa.example.test', redirectTemplate: 'https://aa.example.test/consent?handle={handle}&redirect={redirect}', publicUrl: 'https://agg.example.test', allowedRedirectOrigins: [CORE] });
const problems = (over: Record<string, unknown>, now = NOW) => { try { validateLive({ ...good(), ...over } as any, now); return ''; } catch (e) { return (e as Error).message; } };

test('live validation accepts a complete configuration and normalises it', () => {
  const t = validateLive(good(), NOW); assert.equal(t.kid, kidOf(t.publicPem)); assert.equal(t.aaKeys.length, 1); assert.equal(t.apiKey, 'partner-key-123');
  assert.equal(validateLive({ ...good(), kid: 'partner-kid-1' }, NOW).kid, 'partner-kid-1');
  assert.equal(validateLive({ ...good(), aaPublicPem: certFor(aaKey.privatePem) }, NOW).aaKeys[0], aaKey.publicPem.replace(/\r/g, ''), 'a certificate yields its public key');
});
test('live validation fails, naming every problem, when anything is absent or invalid', () => {
  assert.match(problems({ privatePem: undefined }), /FIU_PRIVATE_KEY_PEM is required/);
  assert.match(problems({ privatePem: 'not a key' }), /not a usable private key/);
  assert.match(problems({ aaPublicPem: undefined }), /AA_PUBLIC_KEY_PEM is required/);
  assert.match(problems({ aaPublicPem: 'garbage' }), /AA_PUBLIC_KEY_PEM is required/);
  assert.match(problems({ aaPublicPem: fiuKey.publicPem }), /FIU's own key/);
  assert.match(problems({ apiKey: undefined }), /FIU_API_KEY/); assert.match(problems({ apiKey: 'sandbox-api-key' }), /sandbox default/);
  assert.match(problems({ fiuId: 'LEDGERLY-FIU' }), /FIU_ID/); assert.match(problems({ aaBaseUrl: 'http://aa.example.test' }), /AA_BASE_URL must be an https/); assert.match(problems({ aaBaseUrl: undefined }), /AA_BASE_URL/);
  assert.match(problems({ publicUrl: 'http://x.test' }), /PUBLIC_URL/); assert.match(problems({ redirectTemplate: 'https://aa.test/c?h={handle}' }), /AA_REDIRECT_TEMPLATE must contain/); assert.match(problems({ redirectTemplate: undefined }), /AA_REDIRECT_TEMPLATE/);
  assert.match(problems({ allowedRedirectOrigins: [] }), /ALLOWED_REDIRECT_ORIGINS/); assert.match(problems({ allowedRedirectOrigins: ['http://app.test'] }), /ALLOWED_REDIRECT_ORIGINS/); assert.match(problems({ kid: 'x' }), /FIU_KEY_ID/);
  const m = problems({ privatePem: undefined, aaPublicPem: undefined, apiKey: undefined }); assert.ok((m.match(/\n - /g) ?? []).length >= 3, 'all problems are reported together');
});
test('weak, wrong-type and out-of-date keys are refused', () => {
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }); const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  assert.match(problems({ privatePem: weak.privateKey.export({ type: 'pkcs8', format: 'pem' }) }), /shorter than 2048/);
  assert.match(problems({ privatePem: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) }), /must be RSA/);
  assert.match(problems({ aaPublicPem: ec.publicKey.export({ type: 'spki', format: 'pem' }) }), /only RSA/);
  const cert = certFor(aaKey.privatePem, 30);
  assert.equal(problems({ aaPublicPem: cert }), ''); assert.match(problems({ aaPublicPem: cert }, new Date('2036-01-01T00:00:00Z')), /certificate expired/); assert.match(problems({ aaPublicPem: cert }, new Date('2000-01-01T00:00:00Z')), /not valid until/);
});
test('during a rollover several AA keys are trusted, each checked on its own; duplicates collapse', () => {
  const t = validateLive({ ...good(), aaPublicPem: aaKey.publicPem + '\n' + certFor(aaKey2.privatePem) + '\n' + aaKey.publicPem }, NOW); assert.equal(t.aaKeys.length, 2); assert.match(t.notes[0], /rollover/);
  assert.equal(pemBlocks(aaKey.publicPem + aaKey2.publicPem).length, 2);
  assert.match(problems({ aaPublicPem: aaKey.publicPem + '\n' + certFor(aaKey2.privatePem, 1) }, new Date('2030-01-01T00:00:00Z')), /certificate expired/);   // one bad key is not hidden by a good one
});

test('live startup fails without keys, never touches the sandbox key file, and rejects the sandbox key', async () => {
  const dir = tmp();
  try {
    assert.throws(() => buildAggregator({ port: 0, trust, dataDir: dir, mode: 'live', ...good(), aaPublicPem: undefined } as any), /Live mode cannot start[\s\S]*AA_PUBLIC_KEY_PEM/);
    assert.throws(() => buildAggregator({ port: 0, trust, dataDir: dir, mode: 'live', ...good(), privatePem: undefined } as any), /FIU_PRIVATE_KEY_PEM/);
    assert.equal(fs.existsSync(path.join(dir, 'fiu-key.json')), false, 'a failed live start does not create sandbox key material');
    const sb = buildAggregator({ port: 0, trust, dataDir: dir, mode: 'sandbox', publicUrl: 'http://127.0.0.1:0', allowedRedirectOrigins: ['http://localhost:3100'] }); sb.db.close();   // creates the sandbox key file
    const sandboxKey = JSON.parse(fs.readFileSync(path.join(dir, 'fiu-key.json'), 'utf8'));
    assert.throws(() => buildAggregator({ port: 0, trust, dataDir: dir, mode: 'live', ...good(), privatePem: sandboxKey.privatePem, publicUrl: 'https://agg.example.test', allowedRedirectOrigins: [CORE] } as any), /same as the sandbox key/);
    const before = fs.readFileSync(path.join(dir, 'fiu-key.json'), 'utf8');
    const live = buildAggregator({ port: 0, trust, dataDir: dir, mode: 'live', ...good(), now: () => NOW } as any); live.db.close();
    assert.equal(fs.readFileSync(path.join(dir, 'fiu-key.json'), 'utf8'), before, 'live mode leaves the sandbox key file alone');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unsigned, wrongly signed or tampered consent artefact is never used to request FI data', async () => {
  assert.throws(() => new Fiu({ fiuId: 'f', apiKey: 'k', privatePem: fiuKey.privatePem, kid: 'kid', aaBaseUrl: 'https://aa.example.test', aaKeys: [] }), /trusted AA public key/);
  const detail = { consentStart: '2026-12-01T00:00:00Z', Customer: { id: '9876543210@x' } }; const body = JSON.stringify(detail);
  const real = globalThis.fetch; let fiRequests = 0;
  const serve = (signed: string | undefined) => { globalThis.fetch = (async (input: any) => { const url = String(input?.url ?? input); if (url.includes('/FI/request')) { fiRequests++; throw new Error('reached FI request'); } return new Response(JSON.stringify({ status: 'ACTIVE', ConsentDetail: detail, signedConsent: signed }), { status: 200 }); }) as typeof fetch; };
  const fiu = new Fiu({ fiuId: 'f', apiKey: 'k', privatePem: fiuKey.privatePem, kid: 'kid', aaBaseUrl: 'https://aa.example.test', aaKeys: [aaKey.publicPem] });
  const tryFetch = () => fiu.fetchAccounts('c1', { from: 'a', to: 'b' });
  const head = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  try {
    for (const [name, sig] of [['missing', undefined], ['wrong key', signDetached(body, aaKey2.privatePem, 'k')], ['someone else (the FIU key)', signDetached(body, fiuKey.privatePem, 'k')], ['tampered body', signDetached(body.replace('2026', '2027'), aaKey.privatePem, 'k')], ['alg none', `${head({ alg: 'none' })}..`], ['alg HS256', `${head({ alg: 'HS256' })}..abc`], ['empty', ''], ['garbage', 'not.a.jws']] as const) {
      serve(sig as string | undefined); await assert.rejects(tryFetch(), (e: any) => e.code === 'bad_consent_signature' && e.status === 502, name);
    }
    assert.equal(fiRequests, 0, 'no FI request was made for any of them');
    serve(signDetached(body, aaKey.privatePem, 'any-kid')); await assert.rejects(tryFetch(), /reached FI request/);   // a correctly signed one gets as far as the FI request
    assert.equal(fiRequests, 1);
    const rolled = new Fiu({ ...fiu.cfg, aaKeys: [aaKey2.publicPem, aaKey.publicPem] }); serve(signDetached(body, aaKey2.privatePem, 'k')); await assert.rejects(rolled.fetchAccounts('c1', { from: 'a', to: 'b' }), /reached FI request/);   // either rollover key verifies
  } finally { globalThis.fetch = real; }
});

// ---------- the live webhook ----------
async function liveService(aaKeys: string) {
  const dir = tmp(); let now = NOW.getTime();
  const svc = buildAggregator({ port: 0, trust, dataDir: dir, mode: 'live', ...good(), aaPublicPem: aaKeys, now: () => new Date(now) } as any); await new Promise<void>((r) => svc.server.listen(0, r)); const port = (svc.server.address() as any).port as number;
  let n = 0; const mk = (status = 'PENDING', user = 7, wid = 3) => { const handle = 'h-' + randomUUID(); const id = 'row-' + ++n + '-' + randomUUID(); svc.db.prepare('INSERT INTO consents(id,user_id,wid,aa_handle,handle,status,created_at) VALUES(?,?,?,?,?,?,?)').run(id, user, wid, 'anumati', handle, status, NOW.toISOString()); return { id, handle }; };
  const fill = (tpl: any, v: Record<string, string>) => JSON.parse(JSON.stringify(tpl).replace(/\{\{(\w+)\}\}/g, (_m, k) => v[k] ?? ''));
  const post = async (payload: unknown, o: { key?: string; raw?: string; sig?: string | null } = {}) => { const raw = o.raw ?? JSON.stringify(payload); const sig = o.sig === undefined ? signDetached(raw, o.key ?? aaKey.privatePem, 'aa-kid') : o.sig; const r = await fetch(`http://127.0.0.1:${port}/v1/webhooks/aa/consent`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-jws-signature': sig } : {}) }, body: raw }); return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
  const status = (id: string) => (svc.db.prepare('SELECT status FROM consents WHERE id=?').get(id) as any).status as string;
  const vars = (c: { handle: string }, extra: Record<string, string> = {}) => ({ handle: c.handle, consentId: 'cons-' + c.handle, txnid: 'tx-' + randomUUID(), timestamp: new Date(now).toISOString(), notifier: 'aa-1', ...extra });
  return { svc, mk, fill, post, status, vars, setNow: (ms: number) => { now = ms; }, done: async () => { await svc.close(); svc.db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a live signed notification updates only the matching consent and is recorded against it', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    const a = t.mk('PENDING', 7, 3), b = t.mk('PENDING', 8, 4); const v = t.vars(a);
    const r = await t.post(t.fill(fixture('approved.json'), v)); assert.equal(r.status, 200); assert.equal(r.body.response, 'OK'); assert.equal(r.body.txnid, v.txnid);
    assert.equal(t.status(a.id), 'ACTIVE'); assert.equal(t.status(b.id), 'PENDING'); assert.equal((t.svc.db.prepare('SELECT consent_id c FROM consents WHERE id=?').get(a.id) as any).c, v.consentId);
    const rec = t.svc.db.prepare('SELECT * FROM webhook_receipts WHERE txnid=?').get(v.txnid) as any; assert.deepEqual({ row: rec.consent_row, u: rec.user_id, w: rec.wid, from: rec.status_from, to: rec.status_to, outcome: rec.outcome, notifier: rec.notifier }, { row: a.id, u: 7, w: 3, from: 'PENDING', to: 'ACTIVE', outcome: 'applied', notifier: 'aa-1' });
    assert.equal((t.svc.db.prepare("SELECT COUNT(*) n FROM consent_events WHERE consent_row=? AND to_status='ACTIVE'").get(a.id) as any).n, 1);
  } finally { await t.done(); }
});
test('invalid, absent and mismatched signatures are rejected before anything else is looked at', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    const a = t.mk(); const p = t.fill(fixture('approved.json'), t.vars(a)); const raw = JSON.stringify(p); const good = signDetached(raw, aaKey.privatePem, 'k'); const head = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    for (const [name, o] of [['unsigned', { sig: null }], ['wrong key', { key: aaKey2.privatePem }], ['the FIU key', { key: fiuKey.privatePem }], ['tampered body', { raw: raw.replace('ACTIVE', 'REVOKED'), sig: good }], ['alg none', { sig: `${head({ alg: 'none' })}..` }], ['garbage', { sig: 'x.y.z' }]] as const) {
      const r = await t.post(p, o as any); assert.equal(r.status, 401, name); assert.equal(r.body.code ?? r.body.error?.code, 'bad_signature', name);
    }
    assert.equal(t.status(a.id), 'PENDING'); assert.equal((t.svc.db.prepare('SELECT COUNT(*) n FROM webhook_receipts').get() as any).n, 0, 'unauthenticated requests leave no trace that could be used to block a real txnid');
  } finally { await t.done(); }
});
test('stale and future-dated notifications are rejected; replays are acknowledged but change nothing', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    const a = t.mk(); const v = t.vars(a);
    assert.equal((await t.post(t.fill(fixture('approved.json'), { ...v, timestamp: new Date(NOW.getTime() - 10 * 60_000).toISOString() }))).status, 400);
    assert.equal((await t.post(t.fill(fixture('approved.json'), { ...v, timestamp: new Date(NOW.getTime() + 10 * 60_000).toISOString() }))).status, 400); assert.equal(t.status(a.id), 'PENDING');
    assert.equal((await t.post(t.fill(fixture('approved.json'), v))).status, 200); assert.equal(t.status(a.id), 'ACTIVE');
    // the same txnid again, now carrying a revoke: the replay is acknowledged and ignored
    const replay = await t.post(t.fill(fixture('revoked-by-user-at-aa.json'), { ...v })); assert.equal(replay.status, 200); assert.equal(t.status(a.id), 'ACTIVE');
    assert.equal((t.svc.db.prepare('SELECT COUNT(*) n FROM webhook_receipts WHERE txnid=?').get(v.txnid) as any).n, 1);
    // a delivery that was fine when sent but arrives after the window is refused
    const late = t.vars(a, { timestamp: NOW.toISOString() }); t.setNow(NOW.getTime() + 6 * 60_000); assert.equal((await t.post(t.fill(fixture('revoked-by-user-at-aa.json'), late))).status, 400); assert.equal(t.status(a.id), 'ACTIVE');
  } finally { await t.done(); }
});
test('unknown handles, mismatched consent ids and impossible transitions are rejected and recorded', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    assert.equal((await t.post(t.fill(fixture('approved.json'), { ...t.vars({ handle: 'nope-123' }) }))).status, 404);
    const a = t.mk(); await t.post(t.fill(fixture('approved.json'), t.vars(a)));   // ACTIVE with consent id cons-<handle>
    assert.equal((await t.post(t.fill(fixture('revoked-by-user-at-aa.json'), t.vars(a, { consentId: 'someone-elses' })))).status, 409);
    assert.equal(t.status(a.id), 'ACTIVE');
    const r = await t.post(t.fill(fixture('rejected-no-consent-id.json'), t.vars(a))); assert.equal(r.status, 409); assert.equal(t.status(a.id), 'ACTIVE');   // ACTIVE -> REJECTED is not a thing
    assert.equal((await t.post(t.fill(fixture('revoked-by-user-at-aa.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'REVOKED');
    assert.equal((await t.post(t.fill(fixture('approved.json'), t.vars(a)))).status, 409); assert.equal(t.status(a.id), 'REVOKED', 'a revoked consent can never be reopened by a notification');
    const outcomes = t.svc.db.prepare('SELECT outcome FROM webhook_receipts ORDER BY rowid').all().map((x: any) => x.outcome); assert.deepEqual(outcomes, ['rejected', 'applied', 'rejected', 'rejected', 'applied', 'rejected']);
  } finally { await t.done(); }
});
test('a consent being withdrawn can only be finished by the AA saying REVOKED, never reopened', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    for (const st of ['REVOKE_PENDING', 'REVOCATION_FAILED']) {
      const a = t.mk(st); assert.equal((await t.post(t.fill(fixture('approved.json'), t.vars(a)))).status, 409); assert.equal(t.status(a.id), st);
      assert.equal((await t.post(t.fill(fixture('paused.json'), t.vars(a)))).status, 409);
      assert.equal((await t.post(t.fill(fixture('revoked-by-user-at-aa.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'REVOKED'); assert.ok((t.svc.db.prepare('SELECT confirmed_revoked_at c FROM consents WHERE id=?').get(a.id) as any).c);
    }
  } finally { await t.done(); }
});
test('partner payload variations: other versions, extra fields, expiry, pause and resume', async () => {
  const t = await liveService(aaKey.publicPem);
  try {
    const a = t.mk(); assert.equal((await t.post(t.fill(fixture('approved-ver-1.1.2-with-extra-fields.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'ACTIVE');
    assert.equal((await t.post(t.fill(fixture('paused.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'PAUSED');
    assert.equal((await t.post(t.fill(fixture('approved.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'ACTIVE');
    assert.equal((await t.post(t.fill(fixture('expired.json'), t.vars(a)))).status, 200); assert.equal(t.status(a.id), 'EXPIRED');
    const b = t.mk(); assert.equal((await t.post(t.fill(fixture('rejected-no-consent-id.json'), t.vars(b)))).status, 200); assert.equal(t.status(b.id), 'REJECTED');
  } finally { await t.done(); }
});
test('malformed notifications from the fixtures are all refused with a clear code', async () => {
  const t = await liveService(aaKey.publicPem);
  try { const a = t.mk(); for (const f of fixture('malformed.json')) { const r = await t.post(t.fill(f.body, t.vars(a))); assert.equal(r.status, f.status, f.name); assert.equal(r.body.code ?? r.body.error?.code, f.code, f.name); } assert.equal(t.status(a.id), 'PENDING'); }
  finally { await t.done(); }
});
test('AA key rollover: both keys verify while trusted, and the retired key stops working once it is removed', async () => {
  const both = await liveService(aaKey.publicPem + '\n' + aaKey2.publicPem);
  try {
    const a = both.mk(), b = both.mk(); assert.equal((await both.post(both.fill(fixture('approved.json'), both.vars(a)), { key: aaKey.privatePem })).status, 200); assert.equal((await both.post(both.fill(fixture('approved.json'), both.vars(b)), { key: aaKey2.privatePem })).status, 200);
  } finally { await both.done(); }
  const after = await liveService(aaKey2.publicPem);
  try { const c = after.mk(); assert.equal((await after.post(after.fill(fixture('approved.json'), after.vars(c)), { key: aaKey.privatePem })).status, 401); assert.equal((await after.post(after.fill(fixture('approved.json'), after.vars(c)), { key: aaKey2.privatePem })).status, 200); }
  finally { await after.done(); }
});
test('notification schema and transitions as pure functions', () => {
  const ok = { ver: '2.0.0', timestamp: NOW.toISOString(), txnid: 't-1', Notifier: { type: 'AA', id: 'a' }, ConsentStatusNotification: { consentHandle: 'h-1', consentId: null, consentStatus: 'PENDING' } };
  assert.equal(parseNotification(ok, NOW.getTime()).status, 'PENDING'); assert.throws(() => parseNotification(null, 0)); assert.throws(() => parseNotification({}, 0));
  assert.equal(transition('PENDING', 'ACTIVE'), 'apply'); assert.equal(transition('ACTIVE', 'ACTIVE'), 'noop'); assert.equal(transition('REVOKED', 'ACTIVE'), 'refuse'); assert.equal(transition('REVOKE_PENDING', 'ACTIVE'), 'refuse'); assert.equal(transition('WEIRD', 'ACTIVE'), 'refuse');
});

test('empty environment variables, as Compose passes unset ones, count as not set', () => {
  const o = aaOptionsFromEnv({ AA_BASE_URL: '', FIU_ID: '  ', FIU_API_KEY: '', FIU_PRIVATE_KEY_PEM: '', AA_PUBLIC_KEY_PEM: '', AA_REDIRECT_TEMPLATE: '', FIU_KEY_ID: '' });
  assert.deepEqual(Object.values(o).filter((x) => x !== undefined), []);
  const set = aaOptionsFromEnv({ AA_BASE_URL: 'https://aa.example.test', FIU_PRIVATE_KEY_PEM: 'line1\\nline2' }); assert.equal(set.aaBaseUrl, 'https://aa.example.test'); assert.equal(set.privatePem, 'line1\nline2');
});
