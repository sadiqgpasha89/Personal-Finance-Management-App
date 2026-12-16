import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createService, HttpError } from '../../../packages/shared/src/server.ts';
import type { Route } from '../../../packages/shared/src/server.ts';
import { env, assertIdentityTrusted, identityFromEnv, trustFromEnv } from '../../../packages/shared/src/index.ts';
import type { Trust } from '../../../packages/shared/src/index.ts';
import { kidOf, newRsa, verifyWithAny } from './crypto.ts';
import { pemBlocks, SANDBOX_API_KEY, SANDBOX_FIU_ID, validateLive } from './trust.ts';
import { NotifyError, parseNotification, transition } from './notify.ts';
import { Fiu } from './fiu.ts';
import { AA_HANDLES, SANDBOX_FIPS } from './fip-data.ts';
import { sandboxRoutes } from './sandbox/aa.ts';

export function buildAggregator(o: { port: number; trust: Trust; dataDir: string; mode: 'sandbox' | 'live'; publicUrl: string; allowedRedirectOrigins: string[]; aaBaseUrl?: string; fiuId?: string; kid?: string; apiKey?: string; privatePem?: string; aaPublicPem?: string; redirectTemplate?: string; now?: () => Date }) {
  fs.mkdirSync(o.dataDir, { recursive: true }); const db = new DatabaseSync(path.join(o.dataDir, 'aggregator.db')); db.exec('PRAGMA journal_mode=WAL');
  // Only consent metadata lives here. Account and transaction data is fetched on demand and returned to the caller, never stored.
  db.exec(`CREATE TABLE IF NOT EXISTS consents(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, wid INTEGER NOT NULL, aa_handle TEXT NOT NULL, handle TEXT NOT NULL UNIQUE, consent_id TEXT, status TEXT NOT NULL, mobile_masked TEXT, created_at TEXT NOT NULL, expires_at TEXT, last_sync_at TEXT, range_from TEXT)`);
  // Consent lifecycle, kept durably: every state change with the evidence the AA gave. No financial data goes in here.
  for (const [t, c, d] of [['consents', 'retain_until', 'TEXT']] as const) if (!(db.prepare(`PRAGMA table_info(${t})`).all() as any[]).some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`);
  db.exec(`CREATE TABLE IF NOT EXISTS consent_events(id INTEGER PRIMARY KEY, consent_row TEXT NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL, from_status TEXT, to_status TEXT, aa_status TEXT, detail TEXT)`);
  for (const [col, ddl] of [['revoke_requested_at', 'TEXT'], ['revoke_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['last_error', 'TEXT'], ['remote_status', 'TEXT'], ['remote_checked_at', 'TEXT'], ['confirmed_revoked_at', 'TEXT']]) if (!(db.prepare('PRAGMA table_info(consents)').all() as any[]).some((x) => x.name === col)) db.exec(`ALTER TABLE consents ADD COLUMN ${col} ${ddl}`);
  // Live and sandbox trust are built separately and never share keys: live validates everything up front and never touches the sandbox key file.
  const keyFile = path.join(o.dataDir, 'fiu-key.json'); let privatePem: string, publicPem: string, kid: string, aaKeys: string[];
  const live = o.mode === 'live' ? validateLive({ privatePem: o.privatePem, aaPublicPem: o.aaPublicPem, apiKey: o.apiKey, fiuId: o.fiuId, aaBaseUrl: o.aaBaseUrl, redirectTemplate: o.redirectTemplate, publicUrl: o.publicUrl, allowedRedirectOrigins: o.allowedRedirectOrigins, kid: o.kid }, o.now?.()) : null;
  if (live) {
    if (fs.existsSync(keyFile) && (JSON.parse(fs.readFileSync(keyFile, 'utf8')).publicPem === live.publicPem)) throw new Error('Live mode cannot start: the FIU key is the same as the sandbox key found in the data directory');
    ({ privatePem, publicPem, kid, aaKeys } = live); for (const n of live.notes) console.warn(JSON.stringify({ level: 'warn', service: 'aggregator', msg: n }));
  } else {
    privatePem = o.privatePem ?? ''; publicPem = '';
    if (!privatePem) { if (fs.existsSync(keyFile)) ({ privatePem, publicPem } = JSON.parse(fs.readFileSync(keyFile, 'utf8'))); else { const k = newRsa(); privatePem = k.privatePem; publicPem = k.publicPem; fs.writeFileSync(keyFile, JSON.stringify(k), { mode: 0o600 }); } }
    const { createPublicKey, createPrivateKey } = require_crypto(); if (!publicPem) publicPem = createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'pem' }) as string;
    kid = kidOf(publicPem); aaKeys = [];
  }
  const apiKey = live?.apiKey ?? o.apiKey ?? SANDBOX_API_KEY; const fiuId = live?.fiuId ?? o.fiuId ?? SANDBOX_FIU_ID;
  const sandbox = o.mode === 'sandbox' ? sandboxRoutes({ fiuApiKey: apiKey, fiuPublicPem: publicPem, fiuWebhook: `http://127.0.0.1:${o.port}/v1/webhooks/aa/consent`, allowedRedirectOrigins: o.allowedRedirectOrigins, now: o.now }) : null;
  if (!live) aaKeys = o.aaPublicPem ? pemBlocks(o.aaPublicPem) : [sandbox!.publicPem];
  const aaBase = live?.aaBaseUrl ?? o.aaBaseUrl ?? `http://127.0.0.1:${o.port}/sandbox-aa`;
  const fiu = new Fiu({ fiuId, apiKey, privatePem, kid, aaBaseUrl: aaBase, aaKeys });
  // Every notification is recorded, accepted or not, against the consent it names. The primary key is what stops a replay.
  db.exec(`CREATE TABLE IF NOT EXISTS webhook_receipts(txnid TEXT PRIMARY KEY, received_at TEXT NOT NULL, notified_at TEXT, notifier TEXT, handle TEXT, consent_row TEXT, user_id INTEGER, wid INTEGER, status_from TEXT, status_to TEXT, outcome TEXT NOT NULL, detail TEXT)`);
  const mine = (userId: number | undefined, id: string) => { const r = db.prepare('SELECT * FROM consents WHERE id=? AND user_id=?').get(id, userId ?? -1) as any; if (!r) throw new HttpError(404, 'not_found', 'Consent not found'); return r; };
  const nowIso = () => (o.now?.() ?? new Date()).toISOString();
  const ACTION = (aa: string) => `Ledgerly has stopped fetching your data, but ${aa} has not confirmed that the consent is withdrawn. Open your Account Aggregator app and revoke the consent for Ledgerly, then check again.`;
  const view = (r: any) => ({ id: r.id, aa_handle: r.aa_handle, status: r.status, mobile_masked: r.mobile_masked, created_at: r.created_at, expires_at: r.expires_at, last_sync_at: r.last_sync_at,
    remote_status: r.remote_status ?? null, remote_checked_at: r.remote_checked_at ?? null, revoke_requested_at: r.revoke_requested_at ?? null, revoke_attempts: r.revoke_attempts ?? 0, last_error: r.last_error ?? null, confirmed_revoked_at: r.confirmed_revoked_at ?? null,
    action_required: r.status === 'REVOKE_PENDING' || r.status === 'REVOCATION_FAILED' ? ACTION(r.aa_handle) : null });
  /** Moves a consent to a new state and writes the lifecycle record. All state changes go through here. */
  const setState = (r: any, to: string, event: string, aaStatus: string | null, detail?: string, extra: Record<string, unknown> = {}) => {
    const sets = ['status=?', 'remote_status=COALESCE(?,remote_status)', 'remote_checked_at=?', ...Object.keys(extra).map((k) => `${k}=?`)];
    db.prepare(`UPDATE consents SET ${sets.join(',')} WHERE id=?`).run(to, aaStatus, nowIso(), ...Object.values(extra) as any[], r.id);
    db.prepare('INSERT INTO consent_events(consent_row,at,event,from_status,to_status,aa_status,detail) VALUES(?,?,?,?,?,?,?)').run(r.id, nowIso(), event, r.status, to, aaStatus, detail ? detail.slice(0, 300) : null);
    return db.prepare('SELECT * FROM consents WHERE id=?').get(r.id) as any;
  };
  const safeErr = (e: any) => `${e?.code ?? e?.status ?? 'error'}: ${String(e?.message ?? e).replace(/[\r\n]+/g, ' ').slice(0, 160)}`;
  const wrap = async <T,>(f: () => Promise<T>) => { try { return await f(); } catch (e: any) { if (e instanceof HttpError) throw e; throw new HttpError(e.status && e.status < 500 ? e.status : 502, e.code ?? 'aa_error', e.message ?? 'Account Aggregator error'); } };
  const refresh = async (r: any) => {
    if (r.status === 'REVOKED' || r.status === 'REJECTED' || r.status === 'EXPIRED') return r;
    if (r.status === 'PENDING') {
      const s = await fiu.handleStatus(r.handle); const status = s.status === 'APPROVED' ? 'ACTIVE' : s.status === 'PENDING' ? 'PENDING' : 'REJECTED';
      if (status !== r.status || s.consentId !== r.consent_id) return setState(r, status, 'handle_status', s.status, undefined, { consent_id: s.consentId }); return r;
    }
    // ACTIVE, REVOKE_PENDING, REVOCATION_FAILED: ask the AA what it holds. The AA's answer, not our own bookkeeping, decides.
    if (!r.consent_id) return r;
    let aa: string; try { aa = await fiu.consentStatus(r.consent_id); } catch { return r; }   // AA unreachable: keep the state we have, do not guess
    if (aa === 'REVOKED') return r.status === 'REVOKED' ? r : setState(r, 'REVOKED', r.status === 'ACTIVE' ? 'revoked_at_aa' : 'revocation_confirmed', aa, undefined, { confirmed_revoked_at: nowIso(), last_error: null });
    if (aa === 'EXPIRED' && r.status === 'ACTIVE') return setState(r, 'EXPIRED', 'expired_at_aa', aa);
    return db.prepare('UPDATE consents SET remote_status=?, remote_checked_at=? WHERE id=?').run(aa, nowIso(), r.id) && { ...r, remote_status: aa, remote_checked_at: nowIso() };
  };
  /**
   * Withdraws a consent. Fetching stops at once (any status other than ACTIVE is refused by /fetch). The consent counts as REVOKED only when
   * the AA itself reports it revoked; otherwise it stays REVOKE_PENDING (asked, not confirmed) or REVOCATION_FAILED (the call failed), both
   * with the action the user still has to take. Safe to call again: it is the retry.
   */
  const revokeConsent = async (r0: any) => {
    if (r0.status === 'REVOKED') return r0;
    let r = r0.status === 'REVOKE_PENDING' ? r0 : setState(r0, 'REVOKE_PENDING', 'revoke_requested', null, undefined, { revoke_requested_at: r0.revoke_requested_at ?? nowIso() });
    db.prepare('UPDATE consents SET revoke_attempts=revoke_attempts+1 WHERE id=?').run(r.id); r = { ...r, revoke_attempts: (r.revoke_attempts ?? 0) + 1 };
    let err: any = null; let consentId = r.consent_id as string | null;
    if (!consentId) { try { consentId = (await fiu.handleStatus(r.handle)).consentId; if (consentId) db.prepare('UPDATE consents SET consent_id=? WHERE id=?').run(consentId, r.id); } catch (e) { err = e; } }
    if (consentId) { try { await fiu.revoke(consentId); } catch (e) { err = e; } }
    let aa: string | null = null; if (consentId) { try { aa = await fiu.consentStatus(consentId); } catch (e) { err ??= e; } }
    const fresh = db.prepare('SELECT * FROM consents WHERE id=?').get(r.id) as any;
    if (aa === 'REVOKED') return setState(fresh, 'REVOKED', 'revocation_confirmed', aa, undefined, { confirmed_revoked_at: nowIso(), last_error: null });
    if (err) return setState(fresh, 'REVOCATION_FAILED', 'revoke_failed', aa, safeErr(err), { last_error: safeErr(err) });
    return setState(fresh, 'REVOKE_PENDING', 'revoke_unconfirmed', aa, consentId ? 'AA did not report REVOKED' : 'consent not yet approved at the AA', { last_error: null });
  };
  const routes: Route[] = [
    { method: 'GET', path: '/v1/providers', callers: ['core'], user: false, handler: () => ({ mode: o.mode, aa_handles: AA_HANDLES, banks: o.mode === 'sandbox' ? SANDBOX_FIPS.map((f) => ({ id: f.id, name: f.name })) : [], sandbox_otp: o.mode === 'sandbox' ? '123456' : undefined }) },
    { method: 'GET', path: '/v1/consents', callers: ['core'], handler: (c) => ({ items: (db.prepare('SELECT * FROM consents WHERE user_id=? ORDER BY created_at DESC').all(c.claims!.sub!) as any[]).map(view) }) },
    { method: 'POST', path: '/v1/consents', callers: ['core'], handler: (c) => wrap(async () => {
      const b = c.body; if (!/^[6-9]\d{9}$/.test(String(b.mobile ?? ''))) throw new HttpError(400, 'validation', 'Enter a 10-digit Indian mobile number', { mobile: 'Invalid' });
      if (!AA_HANDLES.some((h) => h.handle === b.aa_handle)) throw new HttpError(400, 'validation', 'Choose an Account Aggregator', { aa_handle: 'Unknown' });
      if (!b.redirect_url || !o.allowedRedirectOrigins.includes(new URL(b.redirect_url).origin)) throw new HttpError(400, 'validation', 'Redirect URL is not allowed', { redirect_url: 'Not allowed' });
      const months = Math.min(24, Math.max(1, Number(b.months) || 6)); const r = await fiu.createConsent({ mobile: b.mobile, handle: b.aa_handle, months, now: o.now?.() });
      const id = randomUUID(); db.prepare('INSERT INTO consents(id,user_id,wid,aa_handle,handle,status,mobile_masked,created_at,expires_at,range_from) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, c.claims!.sub!, c.claims!.wid ?? 0, b.aa_handle, r.handle, 'PENDING', `${b.mobile.slice(0, 2)}XXXXXX${b.mobile.slice(-2)}`, (o.now?.() ?? new Date()).toISOString(), r.expires_at, r.range_from);
      const approval = o.mode === 'sandbox' ? `${o.publicUrl}/sandbox-aa/approve?handle=${r.handle}&redirect=${encodeURIComponent(b.redirect_url)}` : (o.redirectTemplate ?? '').replace('{handle}', r.handle).replace('{redirect}', encodeURIComponent(b.redirect_url));
      return { id, status: 'PENDING', approval_url: approval };
    }) },
    { method: 'GET', path: '/v1/consents/:id', callers: ['core'], handler: (c) => wrap(async () => view(await refresh(mine(c.claims!.sub, c.params[0])))) },
    { method: 'POST', path: '/v1/consents/:id/fetch', callers: ['core'], handler: (c) => wrap(async () => {
      const r = await refresh(mine(c.claims!.sub, c.params[0])); if (r.status !== 'ACTIVE' || !r.consent_id) throw new HttpError(409, 'consent_not_active', `Consent is ${r.status.toLowerCase()}; approve it in your Account Aggregator first`);
      const to = (o.now?.() ?? new Date()).toISOString().slice(0, 10); const wanted = String(c.body.from ?? new Date((o.now?.() ?? new Date()).getTime() - 120 * 86400000).toISOString().slice(0, 10)); const from = r.range_from && wanted < r.range_from.slice(0, 10) ? r.range_from.slice(0, 10) : wanted;
      const accounts = await fiu.fetchAccounts(r.consent_id, { from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.000Z` });
      const at = (o.now?.() ?? new Date()).toISOString(); db.prepare('UPDATE consents SET last_sync_at=? WHERE id=?').run(at, r.id); return { fetched_at: at, accounts };
    }) },
    { method: 'DELETE', path: '/v1/consents/:id', callers: ['core'], handler: (c) => wrap(async () => { const r = await revokeConsent(mine(c.claims!.sub, c.params[0])); return { ok: r.status === 'REVOKED', remote_revoked: r.status === 'REVOKED', ...view(r) }; }) },
    { method: 'GET', path: '/v1/consents/:id/events', callers: ['core'], handler: (c) => { const r = mine(c.claims!.sub, c.params[0]); return { items: db.prepare('SELECT at,event,from_status,to_status,aa_status,detail FROM consent_events WHERE consent_row=? ORDER BY id').all(r.id) }; } },
    { method: 'POST', path: '/v1/webhooks/aa/consent', auth: 'none', handler: (c) => {
      // 1. Signature over the exact bytes received, against the trusted AA keys of this mode only. Nothing else is looked at before this passes.
      if (!verifyWithAny(c.raw, c.req.headers['x-jws-signature'] as string, aaKeys)) throw new HttpError(401, 'bad_signature', 'Invalid notification signature');
      const nowMs = (o.now?.() ?? new Date()).getTime();
      let n; try { n = parseNotification(c.body, nowMs); } catch (e) { if (e instanceof NotifyError) throw new HttpError(e.status, e.code, e.message); throw e; }
      const ack = { ver: n.ver, timestamp: new Date(nowMs).toISOString(), txnid: n.txnid, response: 'OK' };
      const receipt = (outcome: string, row: any, to: string | null, detail?: string) => db.prepare('INSERT INTO webhook_receipts(txnid,received_at,notified_at,notifier,handle,consent_row,user_id,wid,status_from,status_to,outcome,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(n.txnid, new Date(nowMs).toISOString(), n.timestamp, n.notifier, n.handle, row?.id ?? null, row?.user_id ?? null, row?.wid ?? null, row?.status ?? null, to, outcome, detail ?? null);
      // 2. Replay: a transaction id is processed once. The AA retries deliveries, so a repeat is acknowledged but changes nothing.
      if (db.prepare('SELECT 1 x FROM webhook_receipts WHERE txnid=?').get(n.txnid)) return ack;
      db.prepare('DELETE FROM webhook_receipts WHERE received_at < ?').run(new Date(nowMs - 7 * 86_400_000).toISOString());
      // 3. Correlate to exactly one consent by its handle (and consent id, once known) before anything changes.
      const cur = db.prepare('SELECT * FROM consents WHERE handle=?').get(n.handle) as any;
      if (!cur) { receipt('rejected', null, n.status, 'unknown consent handle'); throw new HttpError(404, 'unknown_handle', 'Unknown consent handle'); }
      if (n.consentId && cur.consent_id && n.consentId !== cur.consent_id) { receipt('rejected', cur, n.status, 'consent id does not match the handle'); throw new HttpError(409, 'consent_mismatch', 'Consent id does not match the handle'); }
      if (n.status === 'ACTIVE' && !n.consentId && !cur.consent_id) { receipt('rejected', cur, n.status, 'approved without a consent id'); throw new HttpError(400, 'bad_notification', 'An approval must carry the consent id'); }
      // 4. Only moves the consent lifecycle allows. A consent being withdrawn can only finish being withdrawn.
      const t = transition(cur.status, n.status);
      if (t === 'refuse') { receipt('rejected', cur, n.status, `transition ${cur.status} -> ${n.status} is not allowed`); throw new HttpError(409, 'invalid_transition', `Consent is ${cur.status}; ${n.status} is not a valid next state`); }
      if (t === 'noop') { receipt('noop', cur, n.status); return ack; }
      setState(cur, n.status, 'notification', n.status, `txn ${n.txnid}`, { consent_id: n.consentId ?? cur.consent_id, ...(n.status === 'REVOKED' ? { confirmed_revoked_at: nowIso(), last_error: null } : {}) });
      receipt('applied', cur, n.status); return ack;
    } },
    // Account deletion. Only once every consent is settled (withdrawn, rejected or expired). The consent lifecycle rows are then kept as evidence, with the
    // person's identifiers removed, until retain_until; /v1/retention/purge removes them after that.
    { method: 'POST', path: '/v1/users/erase', callers: ['core'], handler: (c) => {
      const uid = c.claims!.sub!; const open = db.prepare("SELECT COUNT(*) n FROM consents WHERE user_id=? AND status NOT IN ('REVOKED','REJECTED','EXPIRED')").get(uid) as any;
      if (open.n) throw new HttpError(409, 'consents_not_settled', `${open.n} bank consent(s) are not confirmed withdrawn yet`, { open: String(open.n) });
      const days = Math.max(0, Number(c.body.retain_days ?? 365)); const until = new Date((o.now?.() ?? new Date()).getTime() + days * 86_400_000).toISOString();
      const rows = db.prepare('SELECT id FROM consents WHERE user_id=?').all(uid) as any[];
      db.exec('BEGIN'); try {
        db.prepare("UPDATE webhook_receipts SET user_id=NULL, wid=NULL WHERE user_id=?").run(uid);
        db.prepare("UPDATE consents SET user_id=-1, wid=-1, mobile_masked=NULL, retain_until=? WHERE user_id=?").run(until, uid);
        db.prepare("UPDATE consent_events SET detail=NULL WHERE consent_row IN (SELECT id FROM consents WHERE retain_until=? AND user_id=-1)").run(until);
        db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { anonymised: rows.length, retain_until: rows.length ? until : null };
    } },
    { method: 'POST', path: '/v1/retention/purge', callers: ['core'], user: false, handler: () => {
      const t = (o.now?.() ?? new Date()).toISOString(); const old = (db.prepare("SELECT id FROM consents WHERE user_id=-1 AND retain_until IS NOT NULL AND retain_until<=?").all(t) as any[]).map((r) => r.id);
      for (const id of old) { db.prepare('DELETE FROM consent_events WHERE consent_row=?').run(id); db.prepare('DELETE FROM webhook_receipts WHERE consent_row=?').run(id); db.prepare('DELETE FROM consents WHERE id=?').run(id); }
      return { purged: old.length };
    } },
    ...(sandbox?.routes ?? []),
  ];
  const svc = createService({ name: 'aggregator', port: o.port, trust: o.trust, routes, ready: () => { try { db.prepare('SELECT 1').get(); return true; } catch { return false; } }, onClose: () => db.close() });
  return { ...svc, db, fiu };
}
import { createRequire } from 'node:module';
function require_crypto() { return createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto'); }

/** Optional AA settings from the environment. Compose passes unset variables as empty strings, which must count as "not set" (an empty AA_BASE_URL once made every sandbox consent request fail). */
export function aaOptionsFromEnv(e: Record<string, string | undefined>) {
  const v = (k: string) => (e[k] === undefined || e[k]!.trim() === '' ? undefined : e[k]!); const pem = (k: string) => v(k)?.replace(/\\n/g, '\n');
  return { aaBaseUrl: v('AA_BASE_URL'), fiuId: v('FIU_ID'), apiKey: v('FIU_API_KEY'), privatePem: pem('FIU_PRIVATE_KEY_PEM'), aaPublicPem: pem('AA_PUBLIC_KEY_PEM'), redirectTemplate: v('AA_REDIRECT_TEMPLATE'), kid: v('FIU_KEY_ID') };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const port = Number(env('PORT', '3201')); const mode = env('AA_MODE', 'sandbox') as 'sandbox' | 'live';
  const trust = trustFromEnv(); assertIdentityTrusted(identityFromEnv('aggregator'), trust);
  const svc = buildAggregator({ port, trust, dataDir: env('DATA_DIR', './data'), mode, publicUrl: env('PUBLIC_URL', `http://localhost:${port}`), allowedRedirectOrigins: env('ALLOWED_REDIRECT_ORIGINS', 'http://localhost:3100').split(','),
    ...aaOptionsFromEnv(process.env) });
  svc.installSignals(); svc.listen();
}
