import path from 'node:path';
import { createService, HttpError } from '../../../packages/shared/src/server.ts';
import type { Route } from '../../../packages/shared/src/server.ts';
import { env, assertIdentityTrusted, identityFromEnv, trustFromEnv } from '../../../packages/shared/src/index.ts';
import type { Trust } from '../../../packages/shared/src/index.ts';
import { buildReport, httpProvider, sandboxProvider } from './providers.ts';
import type { Provider } from './providers.ts';
import { Ledger, openLedger } from './ledger.ts';

export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export function validate(b: any, today: string) {
  const f: Record<string, string> = {}; const name = String(b.name ?? '').trim(), pan = String(b.pan ?? '').trim().toUpperCase(), mobile = String(b.mobile ?? '').trim(), dob = String(b.dob ?? '');
  if (name.length < 2 || name.length > 80 || !/^[A-Za-z .'-]+$/.test(name)) f.name = 'Enter your name as on your PAN';
  if (!PAN_RE.test(pan) || pan[3] !== 'P') f.pan = 'Enter a valid individual PAN (like ABCPE1234F)';
  if (!/^[6-9]\d{9}$/.test(mobile)) f.mobile = 'Enter a 10-digit Indian mobile number';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(dob)) || dob > today) f.dob = 'Enter a valid date of birth'; else if (Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) < 18) f.dob = 'You must be 18 or older';
  if (!(b.consent?.given === true) || !b.consent?.text_version) f.consent = 'Consent is required to fetch your credit report';
  if (Object.keys(f).length) throw new HttpError(400, 'validation', 'Please check the highlighted fields', f);
  return { name, pan, mobile, dob };
}
export interface BureauOpts { port: number; trust: Trust; provider: Provider; cooldownSeconds: number; dbFile?: string; dailyLimit?: number; monthlyLimit?: number; dailyAttempts?: number; leaseSeconds?: number; now?: () => Date }
const IDEM_RE = /^[A-Za-z0-9_-]{8,100}$/;
export function buildBureau(o: BureauOpts) {
  const now = () => o.now?.() ?? new Date(); const db = openLedger(o.dbFile ?? ':memory:');
  // Sandbox reports cost nothing and are not real enquiries, so only the cooldown applies to them; limits protect real, paid, regulated enquiries.
  const ledger = new Ledger(db, { cooldownSeconds: o.cooldownSeconds, leaseSeconds: o.leaseSeconds ?? 90, dailyLimit: o.dailyLimit ?? 1, monthlyLimit: o.monthlyLimit ?? 3, dailyAttempts: o.dailyAttempts ?? 5, enforceLimits: !o.provider.sample }, () => now().getTime());
  const routes: Route[] = [
    { method: 'GET', path: '/v1/provider', callers: ['core'], user: false, handler: () => ({ provider: o.provider.name, sample: o.provider.sample, cooldown_seconds: o.cooldownSeconds, real_enquiry: !o.provider.sample, daily_limit: o.provider.sample ? null : ledger.policy.dailyLimit, monthly_limit: o.provider.sample ? null : ledger.policy.monthlyLimit }) },
    { method: 'GET', path: '/v1/enquiries', callers: ['core'], handler: (c) => ({ enquiries: ledger.history(c.claims!.sub!) }) },
    { method: 'POST', path: '/v1/reports', callers: ['core'], handler: async (c) => {
      const today = now().toISOString().slice(0, 10); const req = validate(c.body, today); const uid = c.claims!.sub!; const wid = Number(c.claims!.wid ?? 0);
      const idem = String((c.body as any).idempotency_key ?? ''); if (!IDEM_RE.test(idem)) throw new HttpError(400, 'validation', 'A request key is required', { idempotency_key: 'Send a unique request key (8-100 letters, digits, - or _)' });
      // The claim and the consent record are written before anything is sent to the partner.
      const claim = ledger.claim({ userId: uid, wid, idemKey: idem, provider: o.provider.name, sample: o.provider.sample, panLast4: req.pan.slice(-4), dobYear: Number(req.dob.slice(0, 4)), consentVersion: String(c.body.consent.text_version) });
      if (claim.kind === 'replay') { const rep = JSON.parse(claim.row.report_json ?? 'null'); if (!rep) throw new HttpError(410, 'report_erased', 'The stored report was deleted.'); rep.subject.name = req.name; return { report: rep, enquiry_id: claim.row.id, reused: true }; }
      try { const report = await buildReport(o.provider, { ...req, idempotencyKey: `${uid}-${idem}` }, today); ledger.succeed(claim.id, report); return { report, enquiry_id: claim.id, reused: false }; }
      catch (e: any) { ledger.fail(claim.id, String(e.code ?? 'provider_error'), e.ambiguous !== false); throw new HttpError(e.status ?? 502, e.code ?? 'provider_error', e.ambiguous === false ? 'The credit bureau declined the request. Nothing was charged; try again later.' : 'The credit bureau did not confirm the request. It will not be sent again automatically; check back after the cooldown.'); }   // never echo provider internals or inputs
    } },
    { method: 'POST', path: '/v1/users/erase', callers: ['core'], handler: (c) => ({ erased: ledger.erase(c.claims!.sub!) }) },
    { method: 'POST', path: '/v1/retention/purge', callers: ['core'], user: false, handler: () => ({ purged: ledger.purgeErased() }) },
  ];
  const svc = createService({ name: 'bureau', port: o.port, trust: o.trust, routes }); return Object.assign(svc, { ledger });
}
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const port = Number(env('PORT', '3202')); const mode = env('BUREAU_PROVIDER', 'sandbox');
  const provider = mode === 'http' ? httpProvider(env('BUREAU_BASE_URL'), env('BUREAU_API_KEY')) : sandboxProvider;
  const trust = trustFromEnv(); assertIdentityTrusted(identityFromEnv('bureau'), trust);
  const svc = buildBureau({ port, trust, provider, cooldownSeconds: Number(env('BUREAU_COOLDOWN_S', mode === 'http' ? '86400' : '20')), dbFile: path.join(env('BUREAU_DATA_DIR', './data'), 'bureau.db'), dailyLimit: Number(env('BUREAU_DAILY_LIMIT', '1')), monthlyLimit: Number(env('BUREAU_MONTHLY_LIMIT', '3')) }); svc.installSignals(); svc.listen();
}
