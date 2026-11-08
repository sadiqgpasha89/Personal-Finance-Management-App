import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { configFromEnv, extractJson, isLocalUrl, loadLlm } from './llm.ts';

test('no provider, rules or anthropic means no model in this service', () => {
  assert.deepEqual(configFromEnv({}), { cfg: null });
  assert.deepEqual(configFromEnv({ ASSISTANT_PROVIDER: 'rules' }), { cfg: null });
  assert.deepEqual(configFromEnv({ ASSISTANT_PROVIDER: 'anthropic', ASSISTANT_MODEL: 'x' }), { cfg: null });
  assert.match(configFromEnv({ ASSISTANT_PROVIDER: 'llama' }).problem!, /unknown ASSISTANT_PROVIDER/);
});

test('ollama defaults to the local endpoint and needs only a model name', () => {
  const r = configFromEnv({ ASSISTANT_PROVIDER: 'ollama', ASSISTANT_MODEL: 'qwen2.5:7b' });
  assert.equal(r.cfg?.baseUrl, 'http://127.0.0.1:11434/v1'); assert.equal(r.cfg?.external, false); assert.equal(r.cfg?.model, 'qwen2.5:7b');
  assert.match(configFromEnv({ ASSISTANT_PROVIDER: 'ollama' }).problem!, /ASSISTANT_MODEL/);
});

test('a hosted endpoint needs ALLOW_EXTERNAL_AI=1 and a key, so nothing leaves by accident', () => {
  const base = { ASSISTANT_PROVIDER: 'openai', ASSISTANT_MODEL: 'gpt-4o-mini' };
  assert.match(configFromEnv(base).problem!, /ALLOW_EXTERNAL_AI/);
  assert.match(configFromEnv({ ...base, ALLOW_EXTERNAL_AI: '1' }).problem!, /ASSISTANT_API_KEY/);
  const ok = configFromEnv({ ...base, ALLOW_EXTERNAL_AI: '1', ASSISTANT_API_KEY: 'k' }); assert.equal(ok.cfg?.external, true); assert.equal(ok.cfg?.baseUrl, 'https://api.openai.com/v1');
  const lm = configFromEnv({ ...base, ASSISTANT_BASE_URL: 'http://localhost:1234/v1/' }); assert.equal(lm.cfg?.external, false); assert.equal(lm.cfg?.baseUrl, 'http://localhost:1234/v1');
  assert.match(configFromEnv({ ...base, ASSISTANT_BASE_URL: 'nope' }).problem!, /valid URL/);
  assert.ok(isLocalUrl('http://host.docker.internal:11434/v1')); assert.ok(!isLocalUrl('https://api.openai.com/v1'));
});

test('extractJson tolerates prose and code fences', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 }); assert.deepEqual(extractJson('Sure!\n```json\n{"a":2}\n```'), { a: 2 }); assert.throws(() => extractJson('no json here'));
});

/** A tiny OpenAI-compatible server whose strictness we can dial, to prove the client adapts instead of failing. */
async function fakeApi(rule: (b: any) => { status: number; body: any } | null) {
  const seen: any[] = [];
  const server = http.createServer((req, res) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => {
    const b = JSON.parse(d); seen.push({ url: req.url, auth: req.headers.authorization, b }); const bad = rule(b);
    res.writeHead(bad?.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(bad?.body ?? { choices: [{ message: { content: b.response_format ? '{"intent":"bills"}' : 'Here: {"intent":"bills"}' } }] })); }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); const port = (server.address() as any).port;
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((r) => server.close(() => r())) };
}
const cfg = (url: string) => ({ provider: 'openai' as const, model: 'm1', baseUrl: url, apiKey: 'secret-key', timeoutMs: 5000, external: false });

test('plan sends the schema, the model name and the key, and parses the reply', async () => {
  const api = await fakeApi(() => null);
  try {
    const llm = loadLlm(cfg(api.url)); assert.equal(llm.name, 'openai:m1');
    assert.deepEqual(await llm.plan('SYS', 'when are my bills due', { type: 'object' }), { intent: 'bills' });
    const r = api.seen[0]; assert.equal(r.url, '/v1/chat/completions'); assert.equal(r.auth, 'Bearer secret-key'); assert.equal(r.b.model, 'm1'); assert.equal(r.b.response_format.type, 'json_schema'); assert.match(r.b.messages[0].content, /JSON Schema/);
  } finally { await api.close(); }
});

test('adapts to servers without json_schema, and to models that renamed max_tokens or reject temperature', async () => {
  const api = await fakeApi((b) => {
    if (b.response_format?.type === 'json_schema') return { status: 400, body: { error: { message: 'response_format json_schema is not supported' } } };
    if ('max_tokens' in b) return { status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } } };
    if ('temperature' in b) return { status: 400, body: { error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } } };
    return null;
  });
  try {
    const llm = loadLlm(cfg(api.url)); assert.deepEqual(await llm.plan('S', 'u', {}), { intent: 'bills' });
    const last = api.seen.at(-1).b; assert.equal(last.response_format.type, 'json_object'); assert.ok('max_completion_tokens' in last); assert.ok(!('temperature' in last));
    const n = api.seen.length; await llm.plan('S', 'u', {}); assert.equal(api.seen.length, n + 1, 'quirks are remembered, no retries the second time');
  } finally { await api.close(); }
});

test('auth and server errors surface as errors (the service then falls back to rules) without echoing the key', async () => {
  const api = await fakeApi(() => ({ status: 401, body: { error: { message: 'bad key' } } }));
  try { await assert.rejects(loadLlm(cfg(api.url)).plan('S', 'u', {}), (e: Error) => /401/.test(e.message) && !e.message.includes('secret-key')); } finally { await api.close(); }
});

test('compose returns trimmed text', async () => {
  const api = await fakeApi(() => ({ status: 200, body: { choices: [{ message: { content: '  You pay for 7 subscriptions.  ' } }] } }));
  try { assert.equal(await loadLlm(cfg(api.url)).compose('S', 'u'), 'You pay for 7 subscriptions.'); } finally { await api.close(); }
});
