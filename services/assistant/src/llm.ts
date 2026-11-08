/** The only thing the rest of the service knows about the model. */
export interface Llm {
  name: string;
  /** True when questions leave this machine/network (a hosted API). False for loopback or a private Ollama/LM Studio host. */
  external: boolean;
  plan(system: string, user: string, schema: object): Promise<unknown>;
  compose(system: string, user: string, maxTokens?: number): Promise<string>;
  close(): Promise<void>;
}

export interface LlmConfig { provider: 'openai' | 'ollama'; model: string; baseUrl: string; apiKey?: string; timeoutMs: number; external: boolean }

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal', 'ollama']);
export const isLocalUrl = (u: string) => { try { return LOCAL_HOSTS.has(new URL(u).hostname); } catch { return false; } };

/**
 * The model is chosen in .env, never in code:
 *   ASSISTANT_PROVIDER = unset or rules (default, no model) | ollama | openai   ("anthropic" is handled by the core app, see app/.env.example)
 *   ASSISTANT_MODEL    = the model name your provider knows, e.g. qwen2.5:7b (Ollama) or gpt-4o-mini (OpenAI)
 *   ASSISTANT_BASE_URL = any OpenAI-compatible endpoint (default: Ollama http://127.0.0.1:11434/v1, or https://api.openai.com/v1)
 *   ASSISTANT_API_KEY  = only for hosted APIs
 * A hosted (non-local) endpoint also needs ALLOW_EXTERNAL_AI=1, so nothing leaves the deployment unless the operator says so.
 */
export function configFromEnv(e: Record<string, string | undefined>): { cfg: LlmConfig | null; problem?: string } {
  const provider = (e.ASSISTANT_PROVIDER ?? 'rules').trim().toLowerCase();
  if (provider === 'openai' || provider === 'ollama') {
    const model = e.ASSISTANT_MODEL?.trim(); if (!model) return { cfg: null, problem: `ASSISTANT_PROVIDER=${provider} needs ASSISTANT_MODEL (the model name, e.g. ${provider === 'ollama' ? 'qwen2.5:7b' : 'gpt-4o-mini'})` };
    const baseUrl = (e.ASSISTANT_BASE_URL?.trim() || (provider === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
    try { new URL(baseUrl); } catch { return { cfg: null, problem: 'ASSISTANT_BASE_URL is not a valid URL' }; }
    const external = !isLocalUrl(baseUrl);
    if (external && e.ALLOW_EXTERNAL_AI !== '1') return { cfg: null, problem: `${new URL(baseUrl).host} is not a local host, so questions would leave this deployment. Set ALLOW_EXTERNAL_AI=1 to allow that` };
    if (external && !e.ASSISTANT_API_KEY) return { cfg: null, problem: 'a hosted endpoint needs ASSISTANT_API_KEY' };
    return { cfg: { provider, model, baseUrl, apiKey: e.ASSISTANT_API_KEY || undefined, timeoutMs: Number(e.ASSISTANT_TIMEOUT_S ?? 60) * 1000, external } };
  }
  if (provider === '' || provider === 'rules' || provider === 'none' || provider === 'anthropic') return { cfg: null };   // anthropic: the core app talks to Anthropic directly
  return { cfg: null, problem: `unknown ASSISTANT_PROVIDER "${provider}" (use rules, ollama or openai)` };
}

class HttpFail extends Error { status: number; constructor(status: number, body: string) { super(`model API returned ${status}: ${body.slice(0, 160)}`); this.status = status; } }

/** Pulls the JSON object out of a reply even if the model wrapped it in prose or a code fence. */
export function extractJson(text: string): unknown {
  const t = text.trim(); try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('model reply was not JSON');
}

/**
 * Talks to any OpenAI-compatible /chat/completions endpoint (OpenAI, Ollama, LM Studio, vLLM, OpenRouter, Groq, ...).
 * Servers differ in what they accept, so the request adapts once and remembers: structured output (json_schema, then json_object, then
 * plain text) and the token/temperature parameters newer OpenAI models renamed or restricted.
 */
export function loadLlm(cfg: LlmConfig, fetchImpl: typeof fetch = fetch): Llm {
  const quirks = { format: 0, tokenParam: 'max_tokens' as 'max_tokens' | 'max_completion_tokens', temperature: true };
  async function complete(messages: { role: string; content: string }[], o: { maxTokens: number; temperature: number; schema?: object }): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const body: Record<string, unknown> = { model: cfg.model, messages, [quirks.tokenParam]: o.maxTokens };
      if (quirks.temperature) body.temperature = o.temperature;
      if (o.schema) { if (quirks.format === 0) body.response_format = { type: 'json_schema', json_schema: { name: 'plan', schema: o.schema } }; else if (quirks.format === 1) body.response_format = { type: 'json_object' }; }
      const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(cfg.timeoutMs) });
      if (res.ok) { const j: any = await res.json(); const c = j?.choices?.[0]?.message?.content; if (typeof c !== 'string') throw new Error('model reply had no text'); return c; }
      const text = await res.text();
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        if (quirks.tokenParam === 'max_tokens' && /max_completion_tokens/i.test(text)) { quirks.tokenParam = 'max_completion_tokens'; continue; }
        if (quirks.temperature && /temperature/i.test(text)) { quirks.temperature = false; continue; }
        if (o.schema && quirks.format < 2) { quirks.format++; continue; }
      }
      throw new HttpFail(res.status, text);
    }
    throw new Error('model API rejected the request');
  }
  return {
    name: `${cfg.provider}:${cfg.model}`, external: cfg.external,
    // Reasoning-style models spend tokens thinking before the JSON, so the budget is generous even though the answer is short.
    plan: async (system, user, schema) => extractJson(await complete([{ role: 'system', content: `${system}\n\nReply with only a JSON object that matches this JSON Schema, no other text:\n${JSON.stringify(schema)}` }, { role: 'user', content: user }], { maxTokens: 600, temperature: 0, schema })),
    compose: async (system, user, maxTokens = 260) => (await complete([{ role: 'system', content: system }, { role: 'user', content: user }], { maxTokens, temperature: 0.2 })).trim(),
    close: async () => {},
  };
}
