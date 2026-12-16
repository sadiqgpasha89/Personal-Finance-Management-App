import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpError } from '../../../packages/shared/src/server.ts';

/**
 * Durable enquiry ledger. One row per bureau enquiry attempt, keyed by (user, purpose, idempotency key).
 * States: IN_PROGRESS (a lease is held), SUCCEEDED, FAILED (the partner definitively refused; nothing was created, safe to retry),
 * AMBIGUOUS (the request may have reached the partner but the outcome is unknown; never re-sent automatically).
 * The full PAN, date of birth, mobile number and name are never stored; only the last four of the PAN and the birth year.
 */
export type State = 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED' | 'AMBIGUOUS';
export interface Policy { cooldownSeconds: number; leaseSeconds: number; dailyLimit: number; monthlyLimit: number; dailyAttempts: number; enforceLimits: boolean }
export interface Row { id: number; user_id: number; wid: number; purpose: string; idem_key: string; provider: string; sample: number; state: State; attempts: number; pan_last4: string; dob_year: number; consent_version: string; consent_at: string; started_at: string; lease_until: string | null; finished_at: string | null; error_code: string | null; report_json: string | null }
export const PURPOSE = 'own_credit_report';
const DAY = 86_400_000;

export function openLedger(file: string) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file); db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
  db.exec(`CREATE TABLE IF NOT EXISTS enquiries(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, wid INTEGER NOT NULL, purpose TEXT NOT NULL, idem_key TEXT NOT NULL, provider TEXT NOT NULL, sample INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('IN_PROGRESS','SUCCEEDED','FAILED','AMBIGUOUS')), attempts INTEGER NOT NULL DEFAULT 1, pan_last4 TEXT, dob_year INTEGER, consent_version TEXT NOT NULL, consent_at TEXT NOT NULL,
    started_at TEXT NOT NULL, lease_until TEXT, finished_at TEXT, error_code TEXT, report_json TEXT, erased_at TEXT, UNIQUE(user_id, purpose, idem_key));
    CREATE INDEX IF NOT EXISTS enquiries_user ON enquiries(user_id, purpose, started_at)`);
  if (!(db.prepare('PRAGMA table_info(enquiries)').all() as any[]).some((c) => c.name === 'erased_at')) db.exec('ALTER TABLE enquiries ADD COLUMN erased_at TEXT');
  return db;
}
const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string | null) => (s ? Date.parse(s) : 0);

export type Claim = { kind: 'claimed'; id: number } | { kind: 'replay'; row: Row };
export interface ClaimInput { userId: number; wid: number; idemKey: string; provider: string; sample: boolean; panLast4: string; dobYear: number; consentVersion: string }

export class Ledger {
  db: DatabaseSync; policy: Policy; now: () => number;
  constructor(db: DatabaseSync, policy: Policy, now: () => number) { this.db = db; this.policy = policy; this.now = now; }
  private tx<T>(f: () => T): T { this.db.exec('BEGIN IMMEDIATE'); try { const r = f(); this.db.exec('COMMIT'); return r; } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; } }
  private rows(userId: number) { return this.db.prepare('SELECT * FROM enquiries WHERE user_id=? AND purpose=? ORDER BY id').all(userId, PURPOSE) as unknown as Row[]; }
  /** A lease that ran out means the process died or timed out mid-call: the partner may or may not have the request, so the row becomes AMBIGUOUS and is never re-sent. */
  private expireLeases(userId: number) { this.db.prepare("UPDATE enquiries SET state='AMBIGUOUS', error_code='lease_expired', finished_at=? WHERE user_id=? AND purpose=? AND state='IN_PROGRESS' AND lease_until<=?").run(iso(this.now()), userId, PURPOSE, iso(this.now())); }

  /** Atomically decide whether a partner call may be made, and if so record the claim (and the consent it relies on) before anything is sent. */
  claim(i: ClaimInput): Claim {
    this.tx(() => this.expireLeases(i.userId));   // committed on its own: a refusal below must not undo it
    return this.tx(() => {
      const p = this.policy, t = this.now();
      const rows = this.rows(i.userId); const same = rows.find((r) => r.idem_key === i.idemKey);
      if (same) {
        if (same.pan_last4 !== i.panLast4 || same.dob_year !== i.dobYear) throw new HttpError(422, 'idempotency_mismatch', 'That request key was already used for different details.');
        if (same.state === 'SUCCEEDED') return { kind: 'replay', row: same };
        if (same.state === 'IN_PROGRESS') throw new HttpError(409, 'in_progress', 'This report is already being fetched. Try again shortly.');
        if (same.state === 'AMBIGUOUS') throw new HttpError(409, 'enquiry_unconfirmed', 'An earlier attempt may have reached the bureau but its outcome is unknown, so it will not be sent again yet.');
      }
      const others = rows.filter((r) => r !== same);
      if (others.some((r) => r.state === 'IN_PROGRESS')) throw new HttpError(409, 'in_progress', 'A report is already being fetched for you. Try again shortly.');
      const spent = others.filter((r) => r.state === 'SUCCEEDED' || r.state === 'AMBIGUOUS'); const last = spent.length ? Math.max(...spent.map((r) => ms(r.started_at))) : 0;
      if (last && t - last < p.cooldownSeconds * 1000) throw new HttpError(429, 'cooldown', `A report was requested moments ago. Try again in ${Math.ceil((p.cooldownSeconds * 1000 - (t - last)) / 1000)}s.`);
      if (p.enforceLimits) {
        const real = spent.filter((r) => !r.sample);
        if (real.filter((r) => t - ms(r.started_at) < DAY).length >= p.dailyLimit) throw new HttpError(429, 'daily_limit', 'The daily limit of credit report enquiries has been reached.');
        if (real.filter((r) => t - ms(r.started_at) < 30 * DAY).length >= p.monthlyLimit) throw new HttpError(429, 'monthly_limit', 'The monthly limit of credit report enquiries has been reached.');
        if (others.filter((r) => !r.sample && t - ms(r.started_at) < DAY).length >= p.dailyAttempts) throw new HttpError(429, 'attempt_limit', 'Too many attempts today. Try again tomorrow.');
      }
      const lease = iso(t + p.leaseSeconds * 1000);
      if (same) { this.db.prepare("UPDATE enquiries SET state='IN_PROGRESS', attempts=attempts+1, lease_until=?, error_code=NULL, finished_at=NULL, started_at=?, consent_version=?, consent_at=? WHERE id=?").run(lease, iso(t), i.consentVersion, iso(t), same.id); return { kind: 'claimed', id: same.id }; }
      const r = this.db.prepare('INSERT INTO enquiries(user_id,wid,purpose,idem_key,provider,sample,state,pan_last4,dob_year,consent_version,consent_at,started_at,lease_until) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(i.userId, i.wid, PURPOSE, i.idemKey, i.provider, +i.sample, 'IN_PROGRESS', i.panLast4, i.dobYear, i.consentVersion, iso(t), iso(t), lease);
      return { kind: 'claimed', id: Number(r.lastInsertRowid) };
    });
  }
  succeed(id: number, report: any) { const stored = { ...report, subject: { ...report.subject, name: undefined } };   // the name is not kept; the caller supplies it again on replay
    this.db.prepare("UPDATE enquiries SET state='SUCCEEDED', lease_until=NULL, finished_at=?, error_code=NULL, report_json=? WHERE id=? AND state='IN_PROGRESS'").run(iso(this.now()), JSON.stringify(stored), id); }
  /** `ambiguous` = the request may have been received (timeout, dropped connection, unreadable reply). Otherwise the partner answered with a clear refusal. */
  fail(id: number, code: string, ambiguous: boolean) { this.db.prepare("UPDATE enquiries SET state=?, lease_until=NULL, finished_at=?, error_code=? WHERE id=? AND state='IN_PROGRESS'").run(ambiguous ? 'AMBIGUOUS' : 'FAILED', iso(this.now()), code, id); }
  get(id: number) { return this.db.prepare('SELECT * FROM enquiries WHERE id=?').get(id) as unknown as Row | undefined; }
  history(userId: number) { return this.rows(userId).map((r) => ({ id: r.id, state: r.state, sample: !!r.sample, provider: r.provider, started_at: r.started_at, finished_at: r.finished_at, error_code: r.error_code, consent_version: r.consent_version, consent_at: r.consent_at, attempts: r.attempts })); }
  /** Account deletion: drop the stored reports and the identity hints, keep the bare counters that cooldown and limits need. */
  erase(userId: number) { return Number(this.db.prepare("UPDATE enquiries SET report_json=NULL, pan_last4=NULL, dob_year=NULL, erased_at=? WHERE user_id=?").run(iso(this.now()), userId).changes); }
  /** Erased rows are kept only as long as the cooldown and the monthly limit need them (31 days), then removed. */
  purgeErased() { return Number(this.db.prepare('DELETE FROM enquiries WHERE erased_at IS NOT NULL AND erased_at<=?').run(iso(this.now() - 31 * DAY)).changes); }
}
