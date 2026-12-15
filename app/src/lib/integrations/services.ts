import { callService, ServiceError } from '../../../../packages/shared/src/client';
import { assertIdentityTrusted, identityFromEnv, signToken, trustFromEnv, verifyToken } from '../../../../packages/shared/src/svcauth';
import type { Identity, Trust } from '../../../../packages/shared/src/svcauth';

/** Where the other Ledgerly services live. In Docker/Kubernetes these are the internal service DNS names. */
export const URLS = {
  get aggregator() { return process.env.AGGREGATOR_URL ?? 'http://127.0.0.1:3201'; }, get bureau() { return process.env.BUREAU_URL ?? 'http://127.0.0.1:3202'; }, get assistant() { return process.env.ASSISTANT_URL ?? 'http://127.0.0.1:3203'; },
};
/** Core signs as 'core' with its own private key and trusts the public keys of the other services. Nothing here is shared with them but public keys. */
let ident: Identity | null = null, trusted: Trust | null = null;
export const identity = (): Identity => { if (!ident) { const t = trust(); ident = identityFromEnv('core'); assertIdentityTrusted(ident, t); } return ident; };
export const trust = (): Trust => (trusted ??= trustFromEnv());
/** Tests inject keys here instead of reading the environment. */
export const setServiceAuth = (id: Identity | null, t: Trust | null) => { ident = id; trusted = t; };
export type Svc = keyof typeof URLS;
export const call = <T = any>(svc: Svc, path: string, o: { body?: unknown; method?: string; user?: { id: number; wid: number }; timeoutMs?: number } = {}) =>
  callService<T>({ baseUrl: URLS[svc], audience: svc, identity: identity(), path, ...o });
export const verifyInbound = (header: string | null) => verifyToken(trust(), header?.startsWith('Bearer ') ? header.slice(7) : null, 'core');
export { ServiceError, signToken };
