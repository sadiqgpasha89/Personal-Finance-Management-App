/** Consent status notifications from an AA: strict schema, freshness window and the allowed status transitions. Pure functions, no I/O. */
export const NOTIFY_STATUSES = ['PENDING', 'ACTIVE', 'PAUSED', 'REVOKED', 'EXPIRED', 'REJECTED'] as const;
export const NOTIFY_WINDOW_MS = 5 * 60_000;
export interface Notification { ver: string; timestamp: string; txnid: string; notifier: string; handle: string; consentId: string | null; status: string }
export class NotifyError extends Error { status: number; code: string; constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; } }

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Validates the ReBIT ConsentStatusNotification envelope. Extra fields are tolerated (partners add them); the ones we rely on are not optional. */
export function parseNotification(body: any, now: number, windowMs = NOTIFY_WINDOW_MS): Notification {
  const bad = (m: string) => new NotifyError(400, 'bad_notification', m);
  if (!body || typeof body !== 'object') throw bad('body is not an object');
  const n = body.ConsentStatusNotification; if (!n || typeof n !== 'object') throw bad('ConsentStatusNotification is missing');
  if (typeof body.ver !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(body.ver)) throw bad('ver is missing or malformed');
  if (typeof body.txnid !== 'string' || !ID.test(body.txnid)) throw bad('txnid is missing or malformed');
  if (typeof body.timestamp !== 'string' || Number.isNaN(Date.parse(body.timestamp))) throw bad('timestamp is missing or malformed');
  if (body.Notifier?.type !== 'AA' || typeof body.Notifier?.id !== 'string' || !body.Notifier.id) throw bad('Notifier must identify an AA');
  if (typeof n.consentHandle !== 'string' || !ID.test(n.consentHandle)) throw bad('consentHandle is missing or malformed');
  if (n.consentId != null && (typeof n.consentId !== 'string' || !ID.test(n.consentId))) throw bad('consentId is malformed');
  if (typeof n.consentStatus !== 'string' || !(NOTIFY_STATUSES as readonly string[]).includes(n.consentStatus)) throw bad('consentStatus is not recognised');
  const t = Date.parse(body.timestamp); if (Math.abs(now - t) > windowMs) throw new NotifyError(400, 'stale_notification', 'timestamp is outside the accepted window');
  return { ver: body.ver, timestamp: body.timestamp, txnid: body.txnid, notifier: body.Notifier.id, handle: n.consentHandle, consentId: n.consentId ?? null, status: n.consentStatus };
}

/** What a notification may change. Anything not listed is refused; the same status again is a harmless repeat. */
const ALLOWED: Record<string, string[]> = {
  PENDING: ['ACTIVE', 'REJECTED', 'EXPIRED'],
  ACTIVE: ['PAUSED', 'REVOKED', 'EXPIRED'],
  PAUSED: ['ACTIVE', 'REVOKED', 'EXPIRED'],
  REVOKE_PENDING: ['REVOKED'], REVOCATION_FAILED: ['REVOKED'],   // a consent being withdrawn can only finish being withdrawn
  REVOKED: [], REJECTED: [], EXPIRED: [],
};
export type Transition = 'apply' | 'noop' | 'refuse';
export const transition = (from: string, to: string): Transition => from === to ? 'noop' : (ALLOWED[from] ?? []).includes(to) ? 'apply' : 'refuse';
