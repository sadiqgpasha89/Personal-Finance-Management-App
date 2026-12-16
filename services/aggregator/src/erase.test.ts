import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAggregator } from './main.ts';
import { callService } from '../../../packages/shared/src/client.ts';
import { ids, trust } from '../../../packages/shared/src/testing.ts';

test('account erase waits for settled consents, then anonymises them and keeps them only until retain_until', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-erase-')); let now = Date.parse('2026-12-16T10:00:00Z');
  const svc = buildAggregator({ port: 0, trust, dataDir: dir, mode: 'sandbox', publicUrl: 'http://127.0.0.1:0', allowedRedirectOrigins: ['http://localhost:3100'], now: () => new Date(now) });
  await new Promise<void>((r) => svc.server.listen(0, r)); const base = `http://127.0.0.1:${(svc.server.address() as any).port}`;
  const call = (uid: number, p: string, body: unknown) => callService<any>({ baseUrl: base, audience: 'aggregator', identity: ids.core, path: p, body, user: uid ? { id: uid, wid: uid } : undefined });
  const add = (id: string, uid: number, status: string) => { svc.db.prepare('INSERT INTO consents(id,user_id,wid,aa_handle,handle,status,mobile_masked,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id, uid, uid, 'anumati', 'h-' + id, status, 'XXXXXX3210', '2026-12-01T00:00:00Z'); svc.db.prepare("INSERT INTO consent_events(consent_row,at,event,detail) VALUES(?,?,?,?)").run(id, '2026-12-01T00:00:00Z', 'x', 'mobile 9876543210'); };
  try {
    add('c1', 5, 'ACTIVE'); add('c2', 5, 'REVOKED'); add('c3', 6, 'ACTIVE');
    await assert.rejects(call(5, '/v1/users/erase', {}), (e: any) => e.status === 409 && e.code === 'consents_not_settled');
    assert.equal((svc.db.prepare('SELECT COUNT(*) n FROM consents WHERE user_id=5').get() as any).n, 2, 'nothing changed');
    svc.db.prepare("UPDATE consents SET status='REVOKED' WHERE id='c1'").run();
    const r = await call(5, '/v1/users/erase', { retain_days: 10 }); assert.equal(r.anonymised, 2);
    const rows = svc.db.prepare("SELECT * FROM consents WHERE id IN ('c1','c2')").all() as any[]; for (const x of rows) { assert.equal(x.user_id, -1); assert.equal(x.wid, -1); assert.equal(x.mobile_masked, null); assert.equal(x.retain_until, new Date(now + 10 * 86_400_000).toISOString()); }
    assert.equal((svc.db.prepare("SELECT COUNT(*) n FROM consent_events WHERE consent_row IN ('c1','c2') AND detail IS NOT NULL").get() as any).n, 0);
    assert.equal((svc.db.prepare('SELECT user_id FROM consents WHERE id=?').get('c3') as any).user_id, 6, 'another user is untouched');
    assert.equal((await call(0, '/v1/retention/purge', {})).purged, 0); now += 11 * 86_400_000; assert.equal((await call(0, '/v1/retention/purge', {})).purged, 2);
    assert.equal((svc.db.prepare('SELECT COUNT(*) n FROM consents').get() as any).n, 1); assert.equal((svc.db.prepare("SELECT COUNT(*) n FROM consent_events WHERE consent_row IN ('c1','c2')").get() as any).n, 0);
  } finally { await svc.close(); svc.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
