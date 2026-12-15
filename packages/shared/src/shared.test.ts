import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { signToken, verifyToken, createService, callService, HttpError, ServiceError, assertIdentityTrusted, identityFromEnv, trustFromEnv, identityFrom, newKeyPair, trustFrom, MAX_TTL_SECONDS } from './index.ts';
import { craftToken, ids, impostor, privatePem, publicPems, routeMatrix, trust } from './testing.ts';

const NOW = 1_000_000;
test('tokens verify only for the right audience, signer and time, and the issuer is the signing key', () => {
  const t = signToken(ids.core, { aud: 'aggregator', sub: 7, wid: 9 }, 60, NOW);
  const c = verifyToken(trust, t, 'aggregator', NOW + 30_000)!;
  assert.deepEqual({ ...c, jti: 'x' }, { iss: 'core', aud: 'aggregator', sub: 7, wid: 9, iat: 1000, exp: 1060, jti: 'x' });
  assert.equal(verifyToken(trust, t, 'bureau', NOW + 30_000), null);                       // wrong audience
  assert.equal(verifyToken(trust, t, 'aggregator', NOW + 100_000), null);                  // expired
  assert.equal(verifyToken(trust, t.slice(0, -2) + 'xx', 'aggregator', NOW + 30_000), null); // tampered signature
  assert.equal(verifyToken(trust, 'garbage', 'aggregator'), null); assert.equal(verifyToken(trust, null, 'aggregator'), null); assert.equal(verifyToken(trust, 'a.b.c', 'aggregator'), null);
  assert.equal(verifyToken(trustFrom({ core: publicPems.assistant }), t, 'aggregator', NOW + 30_000), null);  // verifier holds a different key for that name
  assert.throws(() => signToken(ids.core, { aud: 'x' }, 0)); assert.throws(() => signToken(ids.core, { aud: 'x' }, MAX_TTL_SECONDS + 1));
});
test('the assistant cannot sign as the scheduler, the bureau or the aggregator (the issue #1 attack)', () => {
  const now = Math.floor(Date.now() / 1000);
  for (const victim of ['scheduler', 'bureau', 'aggregator', 'core']) {
    const forged = craftToken(ids.assistant, { iss: victim, aud: 'core', iat: now, exp: now + 60, jti: 'jti-0000001' });
    assert.equal(verifyToken(trust, forged, 'core'), null, `assistant key accepted as ${victim}`);
  }
  assert.equal(verifyToken(trust, signToken(ids.assistant, { aud: 'core', sub: 1, wid: 1 }), 'core')!.iss, 'assistant');  // as itself it is fine
  assert.equal(verifyToken(trust, craftToken(impostor('scheduler'), { iss: 'scheduler', aud: 'core', iat: now, exp: now + 60, jti: 'jti-0000001' }), 'core'), null);
});
test('claims are strict: no extras, no half-user tokens, bounded lifetime, no future issue time', () => {
  const t0 = Math.floor(Date.now() / 1000); const mk = (o: Record<string, unknown>) => craftToken(ids.core, { iss: 'core', aud: 'bureau', sub: 1, wid: 1, iat: t0, exp: t0 + 60, jti: 'jti-0000001', ...o });
  assert.ok(verifyToken(trust, mk({}), 'bureau'));
  for (const bad of [{ role: 'admin' }, { sub: undefined }, { wid: undefined }, { sub: 0 }, { sub: 1.5 }, { sub: '1' }, { exp: t0 + MAX_TTL_SECONDS + 100 }, { iat: t0 + 120, exp: t0 + 180 }, { exp: t0 - 1 }, { exp: t0, iat: t0 }, { jti: undefined }, { jti: 'x' }, { aud: undefined }, { iss: 'ghost' }, { iss: '__proto__' }, { iss: 'toString' }])
    assert.equal(verifyToken(trust, mk(bad), 'bureau'), null, JSON.stringify(bad));
  assert.ok(verifyToken(trust, craftToken(ids.core, { iss: 'core', aud: 'bureau', iat: t0, exp: t0 + 60, jti: 'jti-0000001' }), 'bureau'), 'a service-only token (no user) is valid');
});
test('keys load from files or env, must be Ed25519, and the private key must match what the others trust', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'keys-')); const kf = path.join(dir, 'core.key'); const pf = path.join(dir, 'public.json');
  writeFileSync(kf, privatePem('core')); writeFileSync(pf, JSON.stringify(publicPems));
  const id = identityFromEnv('core', { SERVICE_PRIVATE_KEY_FILE: kf }); const tr = trustFromEnv({ SERVICE_PUBLIC_KEYS_FILE: pf }); assertIdentityTrusted(id, tr);
  assert.throws(() => identityFromEnv('core', {}), /own signing key/); assert.throws(() => trustFromEnv({}), /public keys/);
  assert.throws(() => assertIdentityTrusted(identityFrom('core', newKeyPair().privatePem), tr), /does not match/);
  assert.throws(() => assertIdentityTrusted(identityFrom('bureau', privatePem('bureau')), trustFrom({ core: publicPems.core })), /no public key/);
  assert.throws(() => identityFrom('Core!', privatePem('core')), /invalid service name/);
  assert.throws(() => identityFrom('core', 'not a key'));
});
test('a service enforces auth, validates JSON, caps bodies and reports health', async () => {
  const svc = createService({ name: 'demo', port: 0, trust, maxBody: 50, routes: [
    { method: 'POST', path: '/v1/echo', callers: ['core'], handler: (c) => ({ you: c.claims?.sub, iss: c.claims?.iss, got: c.body }) }, { method: 'GET', path: '/v1/boom', callers: ['core'], handler: () => { throw new HttpError(409, 'conflict', 'nope'); } },
    { method: 'GET', path: '/public', auth: 'none', handler: () => ({ hi: 1 }) }, { method: 'GET', path: '/v1/crash', callers: ['core'], handler: () => { throw new Error('secret detail'); } } ] });
  await new Promise<void>((r) => svc.server.listen(0, r)); const port = (svc.server.address() as any).port; const base = `http://127.0.0.1:${port}`;
  const call = (path: string, body?: unknown, user = { id: 5, wid: 1 }) => callService<any>({ baseUrl: base, audience: 'demo', identity: ids.core, path, body, user });
  assert.deepEqual(await call('/v1/echo', { a: 1 }), { you: 5, iss: 'core', got: { a: 1 } });
  assert.equal((await fetch(base + '/healthz').then((r) => r.json())).ok, true); assert.equal((await fetch(base + '/public').then((r) => r.json())).hi, 1);
  assert.equal((await fetch(base + '/v1/echo', { method: 'POST', body: '{}' })).status, 401);
  await assert.rejects(callService({ baseUrl: base, audience: 'demo', identity: ids.assistant, path: '/v1/echo', body: {}, user: { id: 1, wid: 1 } }), (e: ServiceError) => e.status === 403);  // authenticated but not a permitted caller
  await assert.rejects(callService({ baseUrl: base, audience: 'demo', identity: ids.core, path: '/v1/echo', body: {} }), (e: ServiceError) => e.status === 401);  // no user in the token
  await assert.rejects(call('/v1/boom'), (e: ServiceError) => e.status === 409 && e.code === 'conflict');
  await assert.rejects(call('/v1/crash'), (e: ServiceError) => e.status === 500 && !e.message.includes('secret detail'));
  await assert.rejects(call('/v1/echo', { big: 'x'.repeat(200) }), (e: ServiceError) => e.status === 413);
  const bad = await fetch(base + '/v1/echo', { method: 'POST', headers: { authorization: 'Bearer ' + signToken(ids.core, { aud: 'demo', sub: 1, wid: 1 }), 'content-type': 'application/json' }, body: '{nope' }); assert.equal(bad.status, 400);
  await svc.close();
  await assert.rejects(callService({ baseUrl: base, audience: 'demo', identity: ids.core, path: '/v1/echo', body: {}, user: { id: 1, wid: 1 }, timeoutMs: 500 }), (e: ServiceError) => e.status === 503);
});
test('a route without declared callers cannot be registered: new routes are denied by default', () => {
  assert.throws(() => createService({ name: 'demo', port: 0, trust, routes: [{ method: 'GET', path: '/v1/x', handler: () => ({}) }] }), /declares no allowed callers/);
  assert.throws(() => createService({ name: 'demo', port: 0, trust, routes: [{ method: 'GET', path: '/v1/x', callers: [], handler: () => ({}) }] }), /declares no allowed callers/);
  createService({ name: 'demo', port: 0, trust, routes: [{ method: 'GET', path: '/v1/x', auth: 'none', handler: () => ({}) }] });  // explicitly unauthenticated routes are fine
});
test('the identity matrix holds on a generic service', async () => {
  const routes = [{ method: 'GET', path: '/v1/a', callers: ['core'], user: true }, { method: 'POST', path: '/v1/b', callers: ['scheduler', 'core'], user: false }];
  const svc = createService({ name: 'demo', port: 0, trust, routes: routes.map((r) => ({ ...r, handler: () => ({ ok: 1 }) })) });
  await new Promise<void>((r) => svc.server.listen(0, r)); const base = `http://127.0.0.1:${(svc.server.address() as any).port}`;
  try { assert.deepEqual(await routeMatrix({ audience: 'demo', routes, send: async (r, t) => (await fetch(base + r.path, { method: r.method, headers: t ? { authorization: `Bearer ${t}` } : {}, ...(r.method === 'POST' ? { body: '{}' } : {}) })).status }), []); }
  finally { await svc.close(); }
});
