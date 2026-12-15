import { sign } from 'node:crypto';
// Test helper: a throw-away identity per service (generated once per process) and the public keys that verify them. Not exported from index.ts.
import { identityFrom, newKeyPair, trustFrom } from './svcauth.ts';
import type { Identity, Trust } from './svcauth.ts';

export const SERVICE_NAMES = ['core', 'aggregator', 'bureau', 'assistant', 'scheduler'] as const;
const pairs = Object.fromEntries(SERVICE_NAMES.map((n) => [n, newKeyPair()])) as Record<(typeof SERVICE_NAMES)[number], { privatePem: string; publicPem: string }>;
export const ids = Object.fromEntries(SERVICE_NAMES.map((n) => [n, identityFrom(n, pairs[n].privatePem)])) as Record<(typeof SERVICE_NAMES)[number], Identity>;
export const trust: Trust = trustFrom(Object.fromEntries(SERVICE_NAMES.map((n) => [n, pairs[n].publicPem])));
export const publicPems = Object.fromEntries(SERVICE_NAMES.map((n) => [n, pairs[n].publicPem]));
export const privatePem = (n: (typeof SERVICE_NAMES)[number]) => pairs[n].privatePem;
/** An identity that claims to be `name` but whose key nobody trusts (a forged issuer). */
export const impostor = (name: string): Identity => identityFrom(name, newKeyPair().privatePem);

export const craftToken = (signer: Identity, claims: Record<string, unknown>) => { const payload = Buffer.from(JSON.stringify(claims)).toString('base64url'); return `${payload}.${sign(null, Buffer.from(payload), signer.key).toString('base64url')}`; };
export interface MatrixRoute { method: string; path: string; callers: readonly string[]; user: boolean }
/**
 * Drives one route table through every identity attack and returns what went wrong (empty = the matrix holds). `send` performs one request with the given bearer token
 * (or none) and returns the HTTP status. A permitted caller must get past authentication (anything but 401/403); everything else must be refused.
 */
export async function routeMatrix(o: { audience: string; routes: readonly MatrixRoute[]; send: (r: MatrixRoute, token: string | null) => Promise<number>; strictNoUser?: boolean }): Promise<string[]> {
  const bad: string[] = []; const now = Math.floor(Date.now() / 1000);
  const base = (iss: string, extra: Record<string, unknown> = {}) => ({ iss, aud: o.audience, sub: 7, wid: 3, iat: now, exp: now + 60, jti: 'test-jti-0001', ...extra });
  for (const r of o.routes) {
    const label = `${r.method} ${r.path}`; const expect = async (what: string, token: string | null, want: (s: number) => boolean, wantText: string) => { const s = await o.send(r, token); if (!want(s)) bad.push(`${label}: ${what} -> ${s}, expected ${wantText}`); };
    const refused = (s: number) => s === 401 || s === 403; const passed = (s: number) => !refused(s);
    const userless = (c: Record<string, unknown>) => { if (!r.user) { delete c.sub; delete c.wid; } return c; };
    await expect('no token', null, (s) => s === 401, '401'); await expect('garbage token', 'not-a-token', (s) => s === 401, '401');
    for (const caller of r.callers) {
      const id = ids[caller as keyof typeof ids];
      await expect(`valid token from ${caller}`, craftToken(id, userless(base(caller))), passed, 'authenticated');
      await expect(`wrong audience from ${caller}`, craftToken(id, userless(base(caller, { aud: 'someone-else' }))), (s) => s === 401, '401');
      await expect(`expired from ${caller}`, craftToken(id, userless(base(caller, { iat: now - 400, exp: now - 100 }))), (s) => s === 401, '401');
      await expect(`future-dated from ${caller}`, craftToken(id, userless(base(caller, { iat: now + 600, exp: now + 660 }))), (s) => s === 401, '401');
      await expect(`lifetime beyond the maximum from ${caller}`, craftToken(id, userless(base(caller, { exp: now + 7200 }))), (s) => s === 401, '401');
      await expect(`forged: unknown key claiming to be ${caller}`, craftToken(impostor(caller), userless(base(caller))), (s) => s === 401, '401');
      await expect(`unexpected claim from ${caller}`, craftToken(id, userless(base(caller, { admin: true }))), (s) => s === 401, '401');
      if (r.user) {
        await expect(`missing subject from ${caller}`, craftToken(id, base(caller, { sub: undefined, wid: undefined })), (s) => s === 401, '401');
        await expect(`subject without workspace from ${caller}`, craftToken(id, base(caller, { wid: undefined })), (s) => s === 401, '401');
        await expect(`non-integer subject from ${caller}`, craftToken(id, base(caller, { sub: '7' })), (s) => s === 401, '401');
      } else if (o.strictNoUser) await expect(`user token on a service-only route from ${caller}`, craftToken(id, base(caller)), (s) => s === 403, '403');
      for (const other of SERVICE_NAMES.filter((n) => n !== caller)) await expect(`${other}'s key signing as ${caller}`, craftToken(ids[other], userless(base(caller))), (s) => s === 401, '401');
    }
    for (const other of SERVICE_NAMES.filter((n) => !r.callers.includes(n))) {
      await expect(`${other} (not a permitted caller) with a valid token`, craftToken(ids[other], userless(base(other))), (s) => s === 403, '403');
      for (const victim of r.callers) await expect(`${other} claiming to be ${victim}`, craftToken(ids[other], userless(base(victim))), (s) => s === 401, '401');
    }
  }
  return bad;
}

/** Matrix entries for a built service's authenticated routes (path parameters filled with a dummy id). */
export const matrixRoutesOf = (svc: { routes: readonly { method: string; path: string; auth?: string; callers?: readonly string[]; user?: boolean }[] }): MatrixRoute[] =>
  svc.routes.filter((r) => (r.auth ?? 'service') === 'service').map((r) => ({ method: r.method, path: r.path.replace(/:\w+/g, '1'), callers: r.callers!, user: r.user !== false }));
export const httpSend = (base: string) => async (r: MatrixRoute, token: string | null) => (await fetch(base + r.path, { method: r.method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, ...(r.method === 'POST' || r.method === 'PATCH' ? { body: '{}' } : {}) })).status;
