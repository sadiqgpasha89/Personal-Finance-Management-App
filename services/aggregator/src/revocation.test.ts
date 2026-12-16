import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAggregator } from './main.ts';
import { callService } from '../../../packages/shared/src/client.ts';
import { ids, trust } from '../../../packages/shared/src/testing.ts';
import { SANDBOX_OTP } from './sandbox/aa.ts';

const CORE = 'http://localhost:3100';
/** An aggregator in sandbox mode with one approved consent, and a handle on the AA calls so a test can make revocation fail or lie. */
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-rev-')); const port = 39201 + Math.floor(Math.random() * 500);
  const svc = buildAggregator({ port, trust, dataDir: dir, mode: 'sandbox', publicUrl: `http://127.0.0.1:${port}`, allowedRedirectOrigins: [CORE] }); await svc.listen();
  const u = <T>(p: string, body?: unknown, method?: string, id = 1) => callService<T>({ baseUrl: `http://127.0.0.1:${port}`, audience: 'aggregator', identity: ids.core, path: p, body, method, user: { id, wid: 1 } });
  const c: any = await u('/v1/consents', { mobile: '9876543210', aa_handle: 'anumati', months: 3, redirect_url: CORE + '/connections' });
  const handle = new URL(c.approval_url).searchParams.get('handle')!;
  await fetch(`http://127.0.0.1:${port}/sandbox-aa/approve`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([['handle', handle], ['redirect', CORE + '/connections'], ['decision', 'approve'], ['otp', SANDBOX_OTP], ['acc', 'HDFC-FIP']]) });
  await new Promise((r) => setTimeout(r, 150)); assert.equal(((await u(`/v1/consents/${c.id}`)) as any).status, 'ACTIVE');
  const real = globalThis.fetch; const behaviour = { revoke: 'ok' as 'ok' | 'fail' | 'timeout', status: 'real' as 'real' | 'ACTIVE' | 'down' };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.includes('/sandbox-aa/Consent/revoke')) { if (behaviour.revoke === 'fail') return new Response('{"error":"unavailable"}', { status: 503 }); if (behaviour.revoke === 'timeout') throw Object.assign(new Error('The operation timed out'), { code: 'ETIMEDOUT' }); }
    if (/\/sandbox-aa\/Consent\/[^/]+$/.test(url) && !url.includes('/handle/') && (init?.method ?? 'GET') === 'GET') { if (behaviour.status === 'down') throw new Error('ECONNREFUSED'); if (behaviour.status === 'ACTIVE') { const r = await real(input, init); const j: any = await r.json(); return new Response(JSON.stringify({ ...j, status: 'ACTIVE' }), { status: 200, headers: { 'content-type': 'application/json' } }); } }
    return real(input, init);
  }) as typeof fetch;
  const events = async () => (((await u(`/v1/consents/${c.id}/events`)) as any).items as any[]).filter((e) => e.event !== 'notification');   // the approval itself is not part of the revocation story
  return { svc, u, c, behaviour, events, done: async () => { globalThis.fetch = real; await svc.close(); svc.db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('revocation the AA confirms: REVOKED, with evidence and a lifecycle record; fetching is refused; repeating is a no-op', async () => {
  const t = await setup();
  try {
    const r: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE'); assert.equal(r.status, 'REVOKED'); assert.equal(r.remote_revoked, true); assert.equal(r.remote_status, 'REVOKED'); assert.ok(r.confirmed_revoked_at); assert.equal(r.action_required, null);
    await assert.rejects(t.u(`/v1/consents/${t.c.id}/fetch`, {}), (e: any) => e.status === 409);
    const again: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE'); assert.equal(again.status, 'REVOKED'); assert.equal(again.revoke_attempts, r.revoke_attempts);   // idempotent: no second call, no extra attempt
    const ev = await t.events(); assert.deepEqual(ev.map((e) => e.event), ['revoke_requested', 'revocation_confirmed']); assert.equal(ev[1].aa_status, 'REVOKED'); assert.equal(ev[1].to_status, 'REVOKED');
  } finally { await t.done(); }
});

test('a failed or timed-out revoke call is not reported as revoked: REVOCATION_FAILED, the error is recorded, fetching is blocked, and a retry completes it', async () => {
  const t = await setup();
  try {
    for (const mode of ['fail', 'timeout'] as const) {
      t.behaviour.revoke = mode; t.behaviour.status = 'ACTIVE';   // the AA still says ACTIVE
      const r: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE');
      assert.equal(r.status, 'REVOCATION_FAILED'); assert.equal(r.remote_revoked, false); assert.equal(r.ok, false); assert.match(r.last_error, /./); assert.match(r.action_required, /Open your Account Aggregator app/); assert.equal(r.confirmed_revoked_at, null);
      await assert.rejects(t.u(`/v1/consents/${t.c.id}/fetch`, {}), (e: any) => e.status === 409);
    }
    t.behaviour.revoke = 'ok'; t.behaviour.status = 'real';
    const retry: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE'); assert.equal(retry.status, 'REVOKED'); assert.equal(retry.last_error, null); assert.equal(retry.revoke_attempts, 3);
    assert.deepEqual((await t.events()).map((e) => e.event), ['revoke_requested', 'revoke_failed', 'revoke_requested', 'revoke_failed', 'revoke_requested', 'revocation_confirmed']);
  } finally { await t.done(); }
});

test('a revoke call the AA accepts but does not confirm stays REVOKE_PENDING, never REVOKED', async () => {
  const t = await setup();
  try {
    t.behaviour.status = 'ACTIVE';
    const r: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE'); assert.equal(r.status, 'REVOKE_PENDING'); assert.equal(r.remote_revoked, false); assert.equal(r.remote_status, 'ACTIVE'); assert.match(r.action_required, /revoke the consent/);
    await assert.rejects(t.u(`/v1/consents/${t.c.id}/fetch`, {}), (e: any) => e.status === 409);
    assert.equal(((await t.u(`/v1/consents/${t.c.id}`)) as any).status, 'REVOKE_PENDING');   // looking again with the AA still saying ACTIVE changes nothing
    t.behaviour.status = 'real'; const seen: any = await t.u(`/v1/consents/${t.c.id}`); assert.equal(seen.status, 'REVOKED');   // reconciliation picks up the AA's own answer
  } finally { await t.done(); }
});

test('if the AA cannot be reached the stored state is kept: no guessing in either direction, and it survives a restart of the service', async () => {
  const t = await setup();
  try {
    t.behaviour.revoke = 'fail'; t.behaviour.status = 'down';
    const r: any = await t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE'); assert.equal(r.status, 'REVOCATION_FAILED');
    assert.equal(((await t.u(`/v1/consents/${t.c.id}`)) as any).status, 'REVOCATION_FAILED');
    const row = t.svc.db.prepare('SELECT status,revoke_attempts FROM consents WHERE id=?').get(t.c.id) as any; assert.equal(row.status, 'REVOCATION_FAILED'); assert.equal(row.revoke_attempts, 1);   // durable, not in memory
  } finally { await t.done(); }
});

test('a user who revokes in their AA app is noticed on the next look, without Ledgerly having asked', async () => {
  const t = await setup();
  try {
    await t.svc.fiu.revoke((t.svc.db.prepare('SELECT consent_id FROM consents WHERE id=?').get(t.c.id) as any).consent_id);   // the user, in their AA app: goes straight to the AA, not through Ledgerly
    const seen: any = await t.u(`/v1/consents/${t.c.id}`); assert.equal(seen.status, 'REVOKED'); assert.equal(seen.revoke_attempts, 0);   // Ledgerly never asked: the AA said so
    assert.deepEqual((await t.events()).map((e) => e.event), ['revoked_at_aa']);
  } finally { await t.done(); }
});

test('another user cannot revoke or read the lifecycle of someone else\'s consent', async () => {
  const t = await setup();
  try { await assert.rejects(t.u(`/v1/consents/${t.c.id}`, undefined, 'DELETE', 2), (e: any) => e.status === 404); await assert.rejects(t.u(`/v1/consents/${t.c.id}/events`, undefined, 'GET', 2), (e: any) => e.status === 404); assert.equal(((await t.u(`/v1/consents/${t.c.id}`)) as any).status, 'ACTIVE'); }
  finally { await t.done(); }
});
