import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { httpProvider, buildReport } from './providers.ts';

/** Contract between the bureau service and a licensed partner, checked with recorded synthetic fixtures. No real partner or credential is involved. */
const FIX = path.join(import.meta.dirname, '..', 'fixtures', 'partner');
const fx = (n: string) => JSON.parse(fs.readFileSync(path.join(FIX, n), 'utf8'));
const req = { name: 'Asha Verma', dob: '1990-05-17', pan: 'ABCPE1234F', mobile: '9876543210', idempotencyKey: 'user7-attempt-one' };
async function partner(reply: (r: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const seen: { headers: http.IncomingHttpHeaders; body: any }[] = [];
  const srv = http.createServer((r, res) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => { seen.push({ headers: r.headers, body: JSON.parse(b || '{}') }); reply(r, b, res); }); });
  await new Promise<void>((ok) => srv.listen(0, ok)); return { url: `http://127.0.0.1:${(srv.address() as any).port}`, seen, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test('the request to the partner has exactly the agreed shape and carries nothing extra', async () => {
  const exp = fx('request-expected.json'); const p = await partner((_r, _b, res) => res.end(JSON.stringify(fx('response-with-score.json'))));
  try {
    await httpProvider(p.url, 'secret-key', 2000).fetch(req, '2026-12-16'); const s = p.seen[0];
    assert.equal(s.headers.authorization, 'Bearer secret-key'); assert.equal(s.headers['content-type'], 'application/json'); assert.equal(s.headers['idempotency-key'], 'user7-attempt-one');
    assert.deepEqual(Object.keys(s.body).sort(), [...exp.body_fields].sort()); assert.deepEqual(s.body, { name: req.name, dob: req.dob, pan: req.pan, mobile: req.mobile });
    assert.ok(Object.keys(exp.headers).every((h) => h in s.headers));
  } finally { p.close(); }
});
test('partner responses: with a score, without one, with extra fields, and with an empty file all become a valid report', async () => {
  for (const [file, score, estimated] of [['response-with-score.json', 742, false], ['response-without-score.json', null, true], ['response-extra-fields.json', 701, false], ['response-empty-file.json', null, true]] as const) {
    const p = await partner((_r, _b, res) => res.end(JSON.stringify(fx(file))));
    try { const rep = await buildReport(httpProvider(p.url, 'k', 2000), req, '2026-12-16'); assert.equal(rep.sample, false, file); assert.equal(rep.score.estimated, estimated, file); if (score) assert.equal(rep.score.value, score, file); else assert.ok(rep.score.value >= 300 && rep.score.value <= 900, file);
      assert.equal(rep.subject.pan_last4, '234F'); assert.ok(!JSON.stringify(rep).includes('ABCPE1234F'), `${file}: the full PAN must not appear in the report`); } finally { p.close(); }
  }
});
test('malformed partner responses are rejected as ambiguous, never turned into a report', async () => {
  for (const file of ['response-malformed-no-tradelines.json', 'response-malformed-tradelines-not-list.json']) {
    const p = await partner((_r, _b, res) => res.end(JSON.stringify(fx(file)))); try { await assert.rejects(httpProvider(p.url, 'k', 2000).fetch(req, '2026-12-16'), (e: any) => e.code === 'provider_bad_response' && e.ambiguous === true, file); } finally { p.close(); }
  }
});
test('partner failures are classified: clear refusals are retryable, server errors, timeouts and dropped connections are ambiguous', async () => {
  const cases: [string, (res: http.ServerResponse) => void, boolean, string][] = [['400', (r) => { r.statusCode = 400; r.end('{}'); }, false, 'provider_error'], ['401', (r) => { r.statusCode = 401; r.end('{}'); }, false, 'provider_error'], ['503', (r) => { r.statusCode = 503; r.end('{}'); }, false, 'provider_error'],
    ['500', (r) => { r.statusCode = 500; r.end('{}'); }, true, 'provider_error'], ['dropped', (r) => r.destroy(), true, 'provider_unreachable'], ['hang', () => {}, true, 'provider_timeout']];
  for (const [name, f, ambiguous, code] of cases) { const p = await partner((_r, _b, res) => f(res)); try { await assert.rejects(httpProvider(p.url, 'k', 300).fetch(req, '2026-12-16'), (e: any) => e.ambiguous === ambiguous && e.code === code, name); } finally { p.close(); } }
});
