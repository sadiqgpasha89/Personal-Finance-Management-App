import { describe, it, expect, beforeEach, vi } from 'vitest';
process.env.LEDGERLY_DB = ':memory:';
const jar = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (k: string) => (jar.has(k) ? { value: jar.get(k)! } : undefined), set: (k: string, v: string) => { jar.set(k, v); }, delete: (k: string) => { jar.delete(k); } }),
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
}));
import { all, get, run } from './db';
import { createUser, startSession } from './auth';
import { handle } from './api';
import { rate, quoteFor, snapshot, parseProvider, applyProvider, refreshRates, setOverride, MAX_JUMP, MIN_REFRESH_MS } from './fx';
import { convert } from './domain/money';
import * as S from './service';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const day = (d: number) => new Date(NOW - d * 86_400_000).toISOString();
const provider = (over: Record<string, number> = {}, eff = day(0)) => ({ base: 'USD', effective_at: eff, source: 'test-provider', rates: { USD: 1, EUR: 0.9, GBP: 0.8, INR: 84, CAD: 1.35, AUD: 1.5, JPY: 150, ...over } });
const send = async (method: string, path: string, body?: unknown) => handle(new Request('http://localhost:3100/api' + path, { method, headers: { 'content-type': 'application/json', host: 'localhost:3100' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) }), path.split('/').filter(Boolean));
let ownerA: any, ownerB: any;
beforeEach(() => {
  run('DELETE FROM fx_overrides'); run('DELETE FROM fx_rate_history'); run('DELETE FROM fx_meta');
  run("UPDATE fx_rates SET source='demo-seed', effective_at=NULL, fetched_at=NULL, version=0");
  run("UPDATE fx_rates SET rate=CASE quote WHEN 'EUR' THEN 0.92 WHEN 'GBP' THEN 0.79 WHEN 'INR' THEN 83.2 WHEN 'CAD' THEN 1.36 WHEN 'AUD' THEN 1.52 WHEN 'JPY' THEN 150 ELSE 1 END");
  ownerA ??= createUser('fx-a@example.test', 'A', 'correct-horse-9'); ownerB ??= createUser('fx-b@example.test', 'B', 'correct-horse-9');
});

describe('rate convention and minor units', () => {
  it('rates are units of currency per 1 USD; rate(from,to) multiplies from-amounts into to-amounts', () => {
    expect(rate('USD', 'INR')).toBeCloseTo(83.2, 10); expect(rate('INR', 'USD')).toBeCloseTo(1 / 83.2, 12);
    expect(rate('EUR', 'INR')).toBeCloseTo(83.2 / 0.92, 10); expect(rate('INR', 'INR')).toBe(1);
    expect(rate('EUR', 'INR') * rate('INR', 'EUR')).toBeCloseTo(1, 12);   // the two directions are inverses
  });
  it('converts real minor units: USD cents to INR paise (2 decimals) and to JPY (0 decimals), deterministically', () => {
    run("UPDATE fx_rates SET rate=84, source='t', effective_at=? WHERE quote='INR'", day(0)); run("UPDATE fx_rates SET rate=150, source='t', effective_at=? WHERE quote='JPY'", day(0));
    expect(convert(12_345, rate('USD', 'INR'), 'USD', 'INR')).toBe(1_036_980);     // $123.45 → ₹10,369.80 = 1,036,980 paise
    expect(convert(12_345, rate('USD', 'JPY'), 'USD', 'JPY')).toBe(18_518);        // $123.45 → ¥18,518 (rounded; yen has no minor unit)
    expect(convert(1_000_000, rate('INR', 'JPY'), 'INR', 'JPY')).toBe(17_857);     // ₹10,000.00 → ¥17,857
    expect(convert(18_518, rate('JPY', 'USD'), 'JPY', 'USD')).toBe(12_345);        // and back: ¥18,518 → $123.45
  });
  it('a missing rate is an error, never parity', () => {
    run("DELETE FROM fx_rates WHERE quote='AUD'");
    expect(() => rate('AUD', 'USD')).toThrow(/No exchange rate/); expect(() => rate('USD', 'AUD')).toThrow(/No exchange rate/);
    run("INSERT INTO fx_rates(quote,rate,source) VALUES('AUD',1.52,'demo-seed')");
  });
});

describe('freshness', () => {
  it('seed rates are unverified; provider rates are fresh, then stale after FX_MAX_AGE_HOURS', () => {
    expect(quoteFor(undefined, 'INR', NOW).status).toBe('unverified');
    expect(applyProvider(provider(), NOW)).toMatchObject({ ok: true });
    expect(quoteFor(undefined, 'INR', NOW).status).toBe('fresh'); expect(quoteFor(undefined, 'INR', NOW).source).toBe('test-provider');
    expect(quoteFor(undefined, 'INR', NOW + 47 * 3_600_000).status).toBe('fresh');
    expect(quoteFor(undefined, 'INR', NOW + 49 * 3_600_000).status).toBe('stale');
  });
  it('the snapshot lists only the currencies involved, names the source and warns on unverified and stale data', () => {
    let s = snapshot(ownerA.wid, 'INR', ['INR', 'USD', 'EUR'], NOW);
    expect(s.status).toBe('unverified'); expect(s.rates.map((r) => r.currency)).toEqual(['EUR', 'USD']); expect(s.warnings.length).toBe(1);   // USD is the definition, so only EUR warns
    applyProvider(provider(), NOW); s = snapshot(ownerA.wid, 'INR', ['USD', 'EUR'], NOW); expect(s.status).toBe('fresh'); expect(s.warnings).toEqual([]); expect(s.as_of).toBe(day(0));
    s = snapshot(ownerA.wid, 'INR', ['EUR'], NOW + 72 * 3_600_000); expect(s.status).toBe('stale'); expect(s.warnings[0]).toMatch(/out of date/);
    run("DELETE FROM fx_rates WHERE quote='CAD'"); s = snapshot(ownerA.wid, 'INR', ['CAD'], NOW); expect(s.warnings[0]).toMatch(/No exchange rate/);
    run("INSERT INTO fx_rates(quote,rate,source) VALUES('CAD',1.36,'demo-seed')");
  });
});

describe('provider refresh', () => {
  it('parses both common shapes and rejects anything without rates or a valid time', () => {
    expect(parseProvider({ result: 'success', base_code: 'USD', time_last_update_unix: 1_765_800_000, rates: { EUR: 0.9 } }, 'p').effective_at).toBe(new Date(1_765_800_000_000).toISOString());
    expect(parseProvider({ base: 'USD', date: '2026-12-15', rates: {} }, 'p').effective_at).toBe('2026-12-15T00:00:00.000Z');
    expect(() => parseProvider({ base: 'USD', rates: { EUR: 1 } }, 'p')).toThrow(/effective time/); expect(() => parseProvider({}, 'p')).toThrow(/no rates/);
  });
  it('stores a new version with history, and refuses wrong base, future, stale, incomplete, suspicious-jump and not-newer data', () => {
    expect(applyProvider(provider(), NOW)).toMatchObject({ ok: true, updated: 6, version: 1 }); expect(all('SELECT * FROM fx_rate_history').length).toBe(6);
    const bad = (p: any, re: RegExp) => { const r = applyProvider(p, NOW + 3_600_000); expect(r.ok).toBe(false); expect(r.reason).toMatch(re); };
    bad({ ...provider(), base: 'EUR' }, /base/); bad(provider({}, new Date(NOW + 9 * 3_600_000).toISOString()), /future/); bad(provider({}, day(5)), /stale/);
    bad(provider({ INR: NaN as any }), /INR/); bad({ ...provider(), rates: { USD: 1 } }, /missing/); bad(provider({ INR: 84 * (1 + MAX_JUMP + 0.01) }), /moved more than/);
    bad(provider({}, day(0)), /not newer/);
    expect(get("SELECT rate FROM fx_rates WHERE quote='INR'")!.rate).toBe(84);   // every refusal left the stored rates untouched
    expect(applyProvider(provider({ INR: 85 }, new Date(NOW + 3_600_000).toISOString()), NOW + 3_600_000)).toMatchObject({ ok: true, version: 2 });
  });
  it('refreshRates needs a configured URL, is rate-limited, and survives network errors and bad responses', async () => {
    expect((await refreshRates({ now: NOW, url: undefined })).skipped).toMatch(/not configured/);
    const ok = vi.fn(async () => new Response(JSON.stringify({ base: 'USD', date: '2026-12-16', rates: provider().rates }), { status: 200 }));
    expect(await refreshRates({ url: 'https://rates.example.test/usd', fetchImpl: ok as any, now: NOW })).toMatchObject({ ok: true });
    expect((await refreshRates({ url: 'https://rates.example.test/usd', fetchImpl: ok as any, now: NOW + 1000 })).skipped).toMatch(/recently/); expect(ok).toHaveBeenCalledTimes(1);
    const down = vi.fn(async () => { throw new Error('connect ECONNREFUSED'); });
    expect(await refreshRates({ url: 'https://rates.example.test/usd', fetchImpl: down as any, now: NOW + MIN_REFRESH_MS + 1 })).toMatchObject({ ok: false, reason: expect.stringMatching(/ECONNREFUSED/) });
    const five = vi.fn(async () => new Response('x', { status: 503 }));
    expect(await refreshRates({ url: 'https://rates.example.test/usd', fetchImpl: five as any, now: NOW + 2 * MIN_REFRESH_MS + 2 })).toMatchObject({ ok: false, reason: 'provider returned 503' });
    const junk = vi.fn(async () => new Response('{"hello":1}', { status: 200 }));
    expect((await refreshRates({ url: 'https://rates.example.test/usd', fetchImpl: junk as any, now: NOW + 3 * MIN_REFRESH_MS + 3 })).ok).toBe(false);
  });
});

describe('workspace overrides', () => {
  it('apply to their own workspace only, are labelled, and are audited', async () => {
    jar.clear(); await startSession(ownerA.uid);
    expect((await send('PUT', '/fx', { quote: 'INR', rate: 90, note: 'bank rate' })).status).toBe(200);
    expect(rate('USD', 'INR', ownerA.wid)).toBe(90); expect(rate('USD', 'INR', ownerB.wid)).toBeCloseTo(83.2, 10); expect(rate('USD', 'INR')).toBeCloseTo(83.2, 10);
    const q = quoteFor(ownerA.wid, 'INR'); expect(q).toMatchObject({ origin: 'workspace-override', status: 'override', note: 'bank rate' });
    const list: any = await (await send('GET', '/fx')).json(); expect(list.rates.find((r: any) => r.quote === 'INR')).toMatchObject({ origin: 'workspace-override', rate: 90 });
    jar.clear(); await startSession(ownerB.uid); const other: any = await (await send('GET', '/fx')).json(); expect(other.rates.find((r: any) => r.quote === 'INR')).toMatchObject({ origin: 'provider' });
    const log = all("SELECT detail FROM audit_log WHERE workspace_id=? AND entity='fx'", ownerA.wid); expect(log.length).toBe(1); expect(JSON.parse(log[0].detail)).toMatchObject({ quote: 'INR', to: 90 });
    expect(all("SELECT * FROM audit_log WHERE workspace_id=? AND entity='fx'", ownerB.wid)).toEqual([]);
  });
  it('can be removed, and a user in workspace A cannot touch workspace B\'s override', async () => {
    setOverride(ownerB.wid, ownerB.uid, 'EUR', 0.5); jar.clear(); await startSession(ownerA.uid);
    await send('DELETE', '/fx/EUR'); expect(get('SELECT rate FROM fx_overrides WHERE workspace_id=? AND quote=?', ownerB.wid, 'EUR')!.rate).toBe(0.5);
    setOverride(ownerA.wid, ownerA.uid, 'EUR', 0.7); expect((await send('DELETE', '/fx/EUR')).status).toBe(200); expect(get('SELECT 1 x FROM fx_overrides WHERE workspace_id=? AND quote=?', ownerA.wid, 'EUR')).toBeUndefined();
  });
  it('rejects USD, unknown currencies and non-positive rates; the API never writes the shared provider table', async () => {
    jar.clear(); await startSession(ownerA.uid); const before = JSON.stringify(all('SELECT * FROM fx_rates ORDER BY quote'));
    for (const b of [{ quote: 'USD', rate: 2 }, { quote: 'XXX', rate: 1 }, { quote: 'INR', rate: 0 }, { quote: 'INR', rate: -3 }, { quote: 'INR' }]) expect((await send('PUT', '/fx', b)).status, JSON.stringify(b)).toBe(400);
    await send('PUT', '/fx', { quote: 'INR', rate: 99 }); expect(JSON.stringify(all('SELECT * FROM fx_rates ORDER BY quote'))).toBe(before);
  });
});

describe('summaries and base-currency change', () => {
  it('net worth and the dashboard carry the FX snapshot they used, converted with the workspace rates', () => {
    const w = ownerA.wid; run("INSERT INTO accounts(workspace_id,name,type,currency,opening_balance) VALUES(?,?,?,?,?)", w, 'Euro savings', 'checking', 'EUR', 100_000);
    const c: any = { wid: w, userId: ownerA.uid, base: 'INR', startDay: 1, role: 'owner', email: 'x', name: 'x' };
    const nw = S.netWorth(c); expect(nw.fx.rates.map((r: any) => r.currency)).toContain('EUR'); expect(nw.fx.status).toBe('unverified'); expect(nw.fx.warnings.length).toBeGreaterThan(0);
    const before = nw.assets; setOverride(w, ownerA.uid, 'EUR', 0.5); const after = S.netWorth(c);
    expect(after.fx.rates.find((r: any) => r.currency === 'EUR')).toMatchObject({ origin: 'workspace-override', rate: 0.5 }); expect(after.assets).toBeGreaterThan(before);   // €1,000 is worth more rupees when a euro is worth more
    expect((S.dashboard(c) as any).fx.rates.length).toBeGreaterThan(0);
    expect(S.toBase(c, 100_000, 'EUR')).toBe(convert(100_000, 83.2 / 0.5, 'EUR', 'INR'));
    run('DELETE FROM accounts WHERE workspace_id=? AND name=?', w, 'Euro savings');
  });
  it('changing the base currency fails whole (nothing recalculated) when a needed rate is missing, and is audited when it works', async () => {
    jar.clear(); await startSession(ownerA.uid);
    const acct = Number(run("INSERT INTO accounts(workspace_id,name,type,currency,opening_balance) VALUES(?,?,?,?,?)", ownerA.wid, 'Cash JPY', 'cash', 'JPY', 0).lastInsertRowid);
    run("INSERT INTO transactions(workspace_id,account_id,posted_date,amount,currency,base_amount,fx_rate,kind,description) VALUES(?,?,?,?,?,?,?,?,?)", ownerA.wid, acct, '2026-12-01', -1000, 'JPY', -1000, 1, 'expense', 'x');
    run("DELETE FROM fx_rates WHERE quote='JPY'");
    const bad = await send('PATCH', '/settings', { base_currency: 'EUR' }); expect(bad.status).toBe(422);
    expect(get('SELECT base_currency b FROM workspaces WHERE id=?', ownerA.wid)!.b).not.toBe('EUR');
    run("INSERT INTO fx_rates(quote,rate,source) VALUES('JPY',150,'demo-seed')");
    const good = await send('PATCH', '/settings', { base_currency: 'EUR' }); expect(good.status).toBe(200);
    const t = get("SELECT base_amount,fx_rate FROM transactions WHERE workspace_id=? AND description='x'", ownerA.wid)!; expect(t.fx_rate).toBeCloseTo(0.92 / 150, 10);   // JPY → EUR through USD: 0.92 EUR per USD ÷ 150 JPY per USD
    expect(all("SELECT action FROM audit_log WHERE workspace_id=? AND action='base_currency_changed'", ownerA.wid).length).toBe(1);
  });
});
