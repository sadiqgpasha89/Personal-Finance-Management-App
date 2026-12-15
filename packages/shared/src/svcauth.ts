import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * Service-to-service tokens: base64url(payload).base64url(Ed25519 signature).
 *
 * Every service has its OWN private key and can therefore only ever sign as itself (`iss` is not a claim the caller chooses: it is the name of the key that signed).
 * Verifiers hold only PUBLIC keys, so compromising one service lets an attacker act as that service and nobody else. Tokens are short-lived, audience-bound, carry
 * the end user's identity (sub = user id, wid = workspace id) and may contain no other claims. Which issuer may call which route is enforced centrally in server.ts
 * (`Route.callers`) and in core's internal route table; this module only proves who signed what.
 */
export interface ServiceClaims { iss: string; aud: string; sub?: number; wid?: number; iat: number; exp: number; jti: string }
export interface Identity { name: string; key: KeyObject }
export type Trust = Readonly<Record<string, KeyObject>>;

export const MAX_TTL_SECONDS = 900;
const CLAIM_KEYS = new Set(['iss', 'aud', 'sub', 'wid', 'iat', 'exp', 'jti']);
const NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function newKeyPair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string };
}
export function identityFrom(name: string, privatePem: string): Identity {
  if (!NAME_RE.test(name)) throw new Error(`invalid service name '${name}'`);
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('service keys must be Ed25519');
  return { name, key };
}
export function trustFrom(publicPems: Record<string, string>): Trust {
  const out: Record<string, KeyObject> = {};
  for (const [name, pem] of Object.entries(publicPems)) {
    if (!NAME_RE.test(name)) throw new Error(`invalid service name '${name}'`);
    const k = createPublicKey(pem); if (k.asymmetricKeyType !== 'ed25519') throw new Error(`key for '${name}' is not Ed25519`); out[name] = k;
  }
  return Object.freeze(out);
}
/** Private key from SERVICE_PRIVATE_KEY_FILE (preferred: a mounted secret) or SERVICE_PRIVATE_KEY_PEM. Never falls back to a default: a missing key is a startup error. */
export function identityFromEnv(name: string, e: NodeJS.ProcessEnv = process.env): Identity {
  const pem = e.SERVICE_PRIVATE_KEY_FILE ? readFileSync(e.SERVICE_PRIVATE_KEY_FILE, 'utf8') : e.SERVICE_PRIVATE_KEY_PEM;
  if (!pem) throw new Error(`${name}: set SERVICE_PRIVATE_KEY_FILE (or SERVICE_PRIVATE_KEY_PEM): each service needs its own signing key (node scripts/gen-service-keys.mjs)`);
  return identityFrom(name, pem);
}
/** Public keys of every service, from SERVICE_PUBLIC_KEYS_FILE or SERVICE_PUBLIC_KEYS_JSON ({"core": "<PEM>", ...}). Public, safe to distribute. */
export function trustFromEnv(e: NodeJS.ProcessEnv = process.env): Trust {
  const raw = e.SERVICE_PUBLIC_KEYS_FILE ? readFileSync(e.SERVICE_PUBLIC_KEYS_FILE, 'utf8') : e.SERVICE_PUBLIC_KEYS_JSON;
  if (!raw) throw new Error('set SERVICE_PUBLIC_KEYS_FILE (or SERVICE_PUBLIC_KEYS_JSON): the public keys of the Ledgerly services');
  return trustFrom(JSON.parse(raw));
}
/** Startup guard: the private key this process holds must be the one the others trust for its name. */
export function assertIdentityTrusted(id: Identity, trust: Trust) {
  const pub = trust[id.name]; if (!pub) throw new Error(`${id.name}: no public key is registered for this service`);
  const probe = Buffer.from('ledgerly-key-check');
  if (!verify(null, probe, pub, sign(null, probe, id.key))) throw new Error(`${id.name}: the private key does not match the public key the other services trust`);
}

export function signToken(id: Identity, claims: { aud: string; sub?: number; wid?: number }, ttlSeconds = 300, now = Date.now()): string {
  if (!(ttlSeconds > 0 && ttlSeconds <= MAX_TTL_SECONDS)) throw new Error(`token lifetime must be 1..${MAX_TTL_SECONDS} seconds`);
  const iat = Math.floor(now / 1000);
  const payload = b64(JSON.stringify({ iss: id.name, aud: claims.aud, ...(claims.sub !== undefined ? { sub: claims.sub } : {}), ...(claims.wid !== undefined ? { wid: claims.wid } : {}), iat, exp: iat + ttlSeconds, jti: randomUUID() } satisfies ServiceClaims));
  return `${payload}.${b64(sign(null, Buffer.from(payload), id.key))}`;
}
const posInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
/**
 * Returns the claims only if: the token is well formed with exactly the allowed claims; `iss` names a service we hold a public key for AND that key verifies the
 * signature (so a service cannot claim another's identity); `aud` is this service; it is not expired, not issued in the future (30 s skew), and not valid for longer than MAX_TTL.
 */
export function verifyToken(trust: Trust, token: string | undefined | null, aud: string, now = Date.now()): ServiceClaims | null {
  if (!token || typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.'); if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  let c: any; try { c = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); } catch { return null; }
  if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.iss !== 'string' || !Object.hasOwn(trust, c.iss)) return null;
  let sig: Buffer; try { sig = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  let ok = false; try { ok = verify(null, Buffer.from(parts[0]), trust[c.iss], sig); } catch { return null; }
  if (!ok) return null;
  if (Object.keys(c).some((k) => !CLAIM_KEYS.has(k))) return null;
  if (c.aud !== aud || typeof c.jti !== 'string' || c.jti.length < 8 || c.jti.length > 64) return null;
  if (!Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp)) return null;
  if ((c.sub !== undefined && !posInt(c.sub)) || (c.wid !== undefined && !posInt(c.wid)) || (c.sub === undefined) !== (c.wid === undefined)) return null;  // a user token names the user AND the workspace, or neither
  const t = Math.floor(now / 1000);
  if (!(c.exp > t) || c.iat > t + 30 || c.exp - c.iat > MAX_TTL_SECONDS || c.exp <= c.iat) return null;
  return c as ServiceClaims;
}
export const bearer = (h: string | string[] | undefined) => (typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : null);
