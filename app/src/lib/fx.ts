/**
 * Exchange rates.
 *
 * Convention: every rate is "units of QUOTE per 1 USD" (USD = 1). rate(from,to) is the multiplier that turns an amount in
 * `from` into `to`: amount_to = amount_from × rate(from,to) = (per-USD of to) / (per-USD of from). Amounts are converted in
 * minor units by `convert()` (money.ts), which accounts for currencies with different decimals (JPY 0, INR 2).
 *
 * Two layers:
 *  - provider rates (`fx_rates`): global reference data. Only `refreshRates` (run by the scheduler) writes them. Every row
 *    says where it came from (source), when it was valid (effective_at) and when we fetched it. A row seeded with the
 *    database ('demo-seed') or older than FX_MAX_AGE_HOURS (default 48) is reported as unverified / stale.
 *  - workspace overrides (`fx_overrides`): a manual rate set by that workspace's owner, audited, visible only to that
 *    workspace, and always labelled as an override.
 *
 * A missing rate is an error, never parity. Stale and unverified rates are still used (the app has to show something) but
 * every summary carries a snapshot saying so.
 */
import { all, get, run, tx } from './db';
import { ApiError } from './auth';
import { CURRENCIES } from './domain/money';

export const FX_BASE = 'USD';
export type FxStatus = 'fresh' | 'stale' | 'unverified' | 'override';
export const maxAgeMs = () => Math.max(1, Number(process.env.FX_MAX_AGE_HOURS ?? 48)) * 3_600_000;

export interface Quote { quote: string; rate: number; origin: 'provider' | 'workspace-override'; source: string; effective_at: string | null; fetched_at: string | null; version: number; status: FxStatus; note?: string | null }

function providerRow(quote: string) { return get('SELECT * FROM fx_rates WHERE quote=?', quote); }

export function quoteFor(wid: number | undefined, quote: string, now = Date.now()): Quote {
  if (quote === FX_BASE) return { quote, rate: 1, origin: 'provider', source: 'definition', effective_at: null, fetched_at: null, version: 0, status: 'fresh' };
  if (wid != null) {
    const o = get('SELECT * FROM fx_overrides WHERE workspace_id=? AND quote=?', wid, quote);
    if (o) return { quote, rate: o.rate, origin: 'workspace-override', source: 'manual override', effective_at: o.set_at, fetched_at: null, version: 0, status: 'override', note: o.note };
  }
  const r = providerRow(quote);
  if (!r || !(r.rate > 0)) throw new ApiError(422, `No exchange rate is available for ${quote}. An owner can set one in Settings.`, 'fx_missing', { quote });
  const eff = r.effective_at ? Date.parse(r.effective_at) : NaN;
  const status: FxStatus = !r.source || r.source === 'demo-seed' || Number.isNaN(eff) ? 'unverified' : now - eff > maxAgeMs() ? 'stale' : 'fresh';
  return { quote, rate: r.rate, origin: 'provider', source: r.source ?? 'demo-seed', effective_at: r.effective_at ?? null, fetched_at: r.fetched_at ?? null, version: r.version ?? 0, status };
}

/** Multiplier from one currency to another for a workspace (`wid`), or the provider rates when `wid` is omitted. */
export function rate(from: string, to: string, wid?: number): number {
  if (from === to) return 1;
  return quoteFor(wid, to).rate / quoteFor(wid, from).rate;
}

/** What the workspace's summaries relied on: the rates for the currencies involved, their sources, and any warnings. */
export function snapshot(wid: number, base: string, currencies: Iterable<string>, now = Date.now()) {
  const set = [...new Set([...currencies].filter((c) => c && c !== base))].sort();
  const quotes: Quote[] = []; const warnings: string[] = [];
  for (const cur of set) {
    try { const q = quoteFor(wid, cur, now); quotes.push(q);
      if (q.status === 'unverified') warnings.push(`${cur} uses an unverified placeholder rate. Set a rate in Settings or connect a rate provider.`);
      else if (q.status === 'stale') warnings.push(`${cur} rate is out of date (as of ${q.effective_at}).`);
    } catch (e) { warnings.push((e as Error).message); }
  }
  const worst: FxStatus | 'none' = !quotes.length ? 'none' : quotes.some((q) => q.status === 'unverified') ? 'unverified' : quotes.some((q) => q.status === 'stale') ? 'stale' : quotes.some((q) => q.status === 'override') ? 'override' : 'fresh';
  return { convention: `units of currency per 1 ${FX_BASE}`, base, status: worst, as_of: quotes.map((q) => q.effective_at).filter(Boolean).sort()[0] ?? null, rates: quotes.map((q) => ({ currency: q.quote, rate: q.rate, origin: q.origin, source: q.source, effective_at: q.effective_at, status: q.status })), warnings };
}

/** Currencies a workspace actually holds, for its snapshot. */
export const workspaceCurrencies = (wid: number): string[] => [
  ...all('SELECT DISTINCT currency c FROM accounts WHERE workspace_id=?', wid), ...all('SELECT DISTINCT currency c FROM manual_assets WHERE workspace_id=?', wid),
].map((r) => r.c);

/** Every supported currency with the rate this workspace uses, for the settings screen. */
export function listForWorkspace(wid: number, now = Date.now()) {
  return Object.keys(CURRENCIES).map((cur) => { try { return quoteFor(wid, cur, now); } catch { return { quote: cur, rate: null, origin: 'provider', source: 'none', effective_at: null, fetched_at: null, version: 0, status: 'missing' }; } });
}

export function setOverride(wid: number, userId: number, quote: string, rate: number, note?: string | null) {
  if (!(quote in CURRENCIES) || quote === FX_BASE) throw new ApiError(400, `${quote} cannot be overridden`, 'validation');
  if (!Number.isFinite(rate) || rate <= 0) throw new ApiError(400, 'Rate must be positive', 'validation');
  run("INSERT INTO fx_overrides(workspace_id,quote,rate,note,set_by,set_at) VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,quote) DO UPDATE SET rate=excluded.rate,note=excluded.note,set_by=excluded.set_by,set_at=excluded.set_at", wid, quote, rate, note ?? null, userId, new Date().toISOString());
}
export const clearOverride = (wid: number, quote: string) => run('DELETE FROM fx_overrides WHERE workspace_id=? AND quote=?', wid, quote).changes;

// ---------- provider refresh ----------
export interface ProviderResult { base: string; effective_at: string; rates: Record<string, number>; source: string }
/** Accepts the two common JSON shapes: {result,time_last_update_unix,rates,base_code} and {base,date,rates}. Anything else is rejected. */
export function parseProvider(json: any, source: string): ProviderResult {
  const rates = json?.rates; if (!rates || typeof rates !== 'object') throw new Error('provider response has no rates');
  const base = String(json.base_code ?? json.base ?? '');
  const eff = json.time_last_update_unix != null ? new Date(Number(json.time_last_update_unix) * 1000).toISOString() : json.date ? new Date(`${json.date}T00:00:00Z`).toISOString() : null;
  if (!eff || Number.isNaN(Date.parse(eff))) throw new Error('provider response has no valid effective time');
  return { base, effective_at: eff, rates, source };
}
export const MAX_JUMP = 0.2;   // a refresh that moves any rate by more than 20% is rejected as suspect
export const MIN_REFRESH_MS = 30 * 60_000;

export function applyProvider(res: ProviderResult, now = Date.now()): { ok: boolean; reason?: string; updated?: number; version?: number } {
  if (res.base !== FX_BASE) return { ok: false, reason: `provider base is ${res.base}, expected ${FX_BASE}` };
  const eff = Date.parse(res.effective_at);
  if (eff > now + 3_600_000) return { ok: false, reason: 'provider effective time is in the future' };
  if (now - eff > maxAgeMs()) return { ok: false, reason: 'provider data is already stale' };
  const next: Record<string, number> = {};
  for (const cur of Object.keys(CURRENCIES)) {
    if (cur === FX_BASE) continue;
    const v = res.rates[cur]; if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return { ok: false, reason: `provider is missing a valid ${cur} rate` };
    const prev = providerRow(cur);
    if (prev && prev.source !== 'demo-seed' && Math.abs(v / prev.rate - 1) > MAX_JUMP) return { ok: false, reason: `${cur} moved more than ${MAX_JUMP * 100}% in one refresh` };
    next[cur] = v;
  }
  const current = providerRow('EUR');
  if (current?.effective_at && Date.parse(current.effective_at) >= eff && current.source !== 'demo-seed') return { ok: false, reason: 'not newer than the stored rates' };
  const version = (Number(get('SELECT MAX(version) v FROM fx_rates')?.v) || 0) + 1; const fetched = new Date(now).toISOString();
  tx(() => { for (const [q, v] of Object.entries(next)) {
    run('UPDATE fx_rates SET rate=?, source=?, effective_at=?, fetched_at=?, version=? WHERE quote=?', v, res.source, res.effective_at, fetched, version, q);
    run('INSERT INTO fx_rate_history(quote,rate,source,effective_at,fetched_at,version) VALUES(?,?,?,?,?,?)', q, v, res.source, res.effective_at, fetched, version);
  } });
  return { ok: true, updated: Object.keys(next).length, version };
}

/** Fetch from FX_PROVIDER_URL (if configured), at most once per MIN_REFRESH_MS, with a 5 s timeout. Failures leave the stored rates alone. */
export async function refreshRates(opts: { url?: string; fetchImpl?: typeof fetch; now?: number } = {}): Promise<{ ok: boolean; skipped?: string; reason?: string; updated?: number; version?: number }> {
  const url = opts.url ?? process.env.FX_PROVIDER_URL; const now = opts.now ?? Date.now();
  if (!url) return { ok: false, skipped: 'FX_PROVIDER_URL is not configured' };
  const last = Number(get("SELECT value FROM fx_meta WHERE key='last_attempt'")?.value ?? 0);
  if (now - last < MIN_REFRESH_MS) return { ok: false, skipped: 'refreshed recently' };
  run("INSERT INTO fx_meta(key,value) VALUES('last_attempt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(now));
  try {
    const r = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (!r.ok) return { ok: false, reason: `provider returned ${r.status}` };
    return applyProvider(parseProvider(await r.json(), new URL(url).host), now);
  } catch (e) { return { ok: false, reason: (e as Error).message }; }
}
