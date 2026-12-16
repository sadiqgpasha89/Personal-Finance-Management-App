/**
 * Trust configuration for the Account Aggregator boundary.
 *
 * Live mode is strict: it refuses to start unless every key and endpoint it depends on is present and valid, and it never
 * reads or writes the sandbox key file. Sandbox mode keeps its generated throw-away keys. The two never share material.
 */
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { kidOf } from './crypto.ts';

export interface LiveInput { privatePem?: string; aaPublicPem?: string; apiKey?: string; fiuId?: string; aaBaseUrl?: string; redirectTemplate?: string; publicUrl: string; allowedRedirectOrigins: string[]; kid?: string }
export interface LiveTrust { privatePem: string; publicPem: string; kid: string; aaKeys: string[]; apiKey: string; fiuId: string; aaBaseUrl: string; redirectTemplate: string; notes: string[] }
export const SANDBOX_API_KEY = 'sandbox-api-key', SANDBOX_FIU_ID = 'LEDGERLY-FIU';

/** Splits a PEM bundle (several public keys and/or certificates) into its blocks. Used for AA key rollover. */
export const pemBlocks = (pem: string): string[] => [...pem.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g)].map((m) => m[0]);

/** Returns the public key (SPKI PEM) of one block, checking certificate validity dates and key strength. Throws a readable message. */
function publicKeyOf(block: string, now: Date, label: string): string {
  let key;
  if (/BEGIN CERTIFICATE/.test(block)) {
    const cert = new X509Certificate(block);
    if (new Date(cert.validFrom) > now) throw new Error(`${label}: certificate is not valid until ${cert.validFrom}`);
    if (new Date(cert.validTo) < now) throw new Error(`${label}: certificate expired on ${cert.validTo}`);
    key = cert.publicKey;
  } else key = createPublicKey(block);
  if (key.asymmetricKeyType !== 'rsa') throw new Error(`${label}: only RSA keys are supported (got ${key.asymmetricKeyType})`);
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error(`${label}: RSA key is shorter than 2048 bits`);
  return key.export({ type: 'spki', format: 'pem' }) as string;
}

/** Validates everything live mode needs and returns it normalised, or throws one error listing every problem. */
export function validateLive(i: LiveInput, now = new Date()): LiveTrust {
  const problems: string[] = []; const notes: string[] = []; let privatePem = '', publicPem = '', kid = ''; const aaKeys: string[] = [];
  if (!i.privatePem) problems.push('FIU_PRIVATE_KEY_PEM is required (the FIU signing key registered with the Account Aggregator)');
  else try {
    const k = createPrivateKey(i.privatePem); if (k.asymmetricKeyType !== 'rsa') throw new Error(`must be RSA (got ${k.asymmetricKeyType})`); if ((k.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('RSA key is shorter than 2048 bits');
    privatePem = i.privatePem; publicPem = createPublicKey(k).export({ type: 'spki', format: 'pem' }) as string;
  } catch (e) { problems.push(`FIU_PRIVATE_KEY_PEM is not a usable private key: ${(e as Error).message}`); }
  if (i.kid != null && !/^[\w.:-]{4,128}$/.test(i.kid)) problems.push('FIU_KEY_ID must be 4-128 characters of letters, digits, . _ : -'); else if (publicPem) kid = i.kid ?? kidOf(publicPem);
  const blocks = i.aaPublicPem ? pemBlocks(i.aaPublicPem) : [];
  if (!blocks.length) problems.push('AA_PUBLIC_KEY_PEM is required: the AA public key or certificate used to verify consent artefacts and notifications (several may be listed during a rollover)');
  blocks.forEach((b, n) => { try { const pk = publicKeyOf(b, now, `AA_PUBLIC_KEY_PEM #${n + 1}`); if (publicPem && createHash('sha256').update(pk).digest('hex') === createHash('sha256').update(publicPem).digest('hex')) throw new Error(`AA_PUBLIC_KEY_PEM #${n + 1} is the FIU's own key; the AA's key is needed`); if (!aaKeys.includes(pk)) aaKeys.push(pk); } catch (e) { problems.push((e as Error).message); } });
  if (!i.apiKey || i.apiKey === SANDBOX_API_KEY) problems.push('FIU_API_KEY must be set to the partner-issued key (the sandbox default is not allowed in live mode)');
  if (!i.fiuId || i.fiuId === SANDBOX_FIU_ID) problems.push('FIU_ID must be set to the registered FIU identifier (the sandbox default is not allowed in live mode)');
  const https = (u: string | undefined, name: string) => { try { if (new URL(u ?? '').protocol !== 'https:') throw 0; } catch { problems.push(`${name} must be an https URL`); } };
  https(i.aaBaseUrl, 'AA_BASE_URL'); https(i.publicUrl, 'PUBLIC_URL');
  if (!i.redirectTemplate || !i.redirectTemplate.includes('{handle}') || !i.redirectTemplate.includes('{redirect}')) problems.push('AA_REDIRECT_TEMPLATE must contain {handle} and {redirect}'); else https(i.redirectTemplate.replace('{handle}', 'h').replace('{redirect}', 'r'), 'AA_REDIRECT_TEMPLATE');
  if (!i.allowedRedirectOrigins.length || i.allowedRedirectOrigins.some((o) => { try { return new URL(o).protocol !== 'https:'; } catch { return true; } })) problems.push('ALLOWED_REDIRECT_ORIGINS must list https origins');
  if (problems.length) throw new Error(`Live mode cannot start:\n - ${problems.join('\n - ')}`);
  if (aaKeys.length > 1) notes.push(`${aaKeys.length} AA keys are trusted (rollover in progress): remove the old one when the AA has retired it`);
  return { privatePem, publicPem, kid, aaKeys, apiKey: i.apiKey!, fiuId: i.fiuId!, aaBaseUrl: i.aaBaseUrl!, redirectTemplate: i.redirectTemplate!, notes };
}
