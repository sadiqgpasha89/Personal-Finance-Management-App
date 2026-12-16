import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildScheduler } from './main.ts';
import { verifyToken } from '../../../packages/shared/src/svcauth.ts';
import { ids, trust, routeMatrix, matrixRoutesOf, httpSend } from '../../../packages/shared/src/testing.ts';

test('a tick calls core with a scheduler-signed token and records the result', async () => {
  const seen: any[] = []; const core = http.createServer((req, res) => { seen.push({ url: req.url, claims: verifyToken(trust, req.headers.authorization?.slice(7), 'core') }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ goals: { ran: 2, skipped: 0 }, links: { synced: 1, failed: 0 }, at: 'now' })); });
  await new Promise<void>((r) => core.listen(0, r)); const port = (core.address() as any).port;
  const s = buildScheduler({ port: 0, trust, identity: ids.scheduler, coreUrl: `http://127.0.0.1:${port}`, intervalSeconds: 3600 });
  try { await s.run(); assert.equal(seen[0].url, '/api/internal/jobs/run-due'); assert.equal(seen[0].claims.iss, 'scheduler'); assert.equal(s.state.last!.ok, true); assert.equal(s.state.runs, 1); }
  finally { s.stop(); core.close(); }
});
test('a failing core is recorded, not thrown, so the loop keeps running', async () => {
  const s = buildScheduler({ port: 0, trust, identity: ids.scheduler, coreUrl: 'http://127.0.0.1:1', intervalSeconds: 3600 }); try { await s.run(); assert.equal(s.state.last!.ok, false); assert.equal(s.state.runs, 1); } finally { s.stop(); }
});

test('a failed tick is retried on the next tick and recovers once core answers', async () => {
  let up = false; let hits = 0; const core = http.createServer((_req, res) => { hits++; if (!up) { res.statusCode = 503; res.end('{}'); return; } res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ goals: { ran: 0, skipped: 0 }, links: { synced: 0, failed: 0 }, at: 'now' })); });
  await new Promise<void>((r) => core.listen(0, r)); const s = buildScheduler({ port: 0, trust, identity: ids.scheduler, coreUrl: `http://127.0.0.1:${(core.address() as any).port}`, intervalSeconds: 3600 });
  try { await s.run(); assert.equal(s.state.last!.ok, false); await s.run(); assert.equal(s.state.last!.ok, false); up = true; await s.run(); assert.equal(s.state.last!.ok, true); assert.equal(s.state.runs, 3); assert.equal(hits, 3, 'every tick actually called core again'); }
  finally { s.stop(); core.closeAllConnections(); core.close(); }
});

test('identity matrix: only core may read the scheduler state; forged, expired and future-dated tokens are rejected', async () => {
  const s = buildScheduler({ port: 0, trust, identity: ids.scheduler, coreUrl: 'http://127.0.0.1:1', intervalSeconds: 3600 }); await new Promise<void>((r) => s.server.listen(0, r)); const base = `http://127.0.0.1:${(s.server.address() as any).port}`;
  try { assert.deepEqual(await routeMatrix({ audience: 'scheduler', routes: matrixRoutesOf(s), send: httpSend(base) }), []); } finally { s.stop(); await s.close(); }
});
