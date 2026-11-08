import { Ctx } from '../auth';
import { getProfile } from '../profile';
import { askClaude, llmConfigured, CHAT_MODEL } from './agent';
import { localAnswer } from './local';
import { call, ServiceError } from '../integrations/services';

/**
 * Which brain answers, chosen by ASSISTANT_PROVIDER in .env:
 *  - unset (default): the assistant service with no model: built-in rules answer, and chat history is still saved. Nothing leaves the deployment.
 *  - ollama | openai: the assistant service, using the model named in ASSISTANT_MODEL (Ollama, or any OpenAI-compatible API). If that
 *    endpoint is not a local host the operator must also set ALLOW_EXTERNAL_AI=1, and each user must opt in under Profile > Privacy choices.
 *  - rules: core's built-in engine only; the assistant service is not used at all.
 *  - anthropic: Claude called directly from core (needs ANTHROPIC_API_KEY and ALLOW_EXTERNAL_AI=1; the user must opt in too).
 * The rules engine is also the automatic fallback whenever the chosen model is unreachable.
 */
export type Provider = 'service' | 'rules' | 'claude';
export const provider = (): Provider => { const p = (process.env.ASSISTANT_PROVIDER ?? '').trim().toLowerCase(); return p === 'anthropic' ? 'claude' : p === 'rules' ? 'rules' : 'service'; };
export interface ChatReply { reply: string; engine: string; tools_used: string[]; conversation_id: string | null; note?: string }
const user = (c: Ctx) => ({ id: c.userId, wid: c.wid });

let statusCache: { at: number; v: any } | null = null;
const serviceStatus = async (c: Ctx) => { if (!statusCache || Date.now() - statusCache.at > 15_000) statusCache = { at: Date.now(), v: await call('assistant', '/v1/status', { user: user(c), timeoutMs: 3000 }).catch(() => null) }; return statusCache.v as { llm: string | null; external: boolean } | null; };
const NEEDS_OPT_IN = 'This model is hosted outside your deployment. Turn on the AI assistant in your profile (Privacy choices) to use it; until then answers come from built-in rules.';
export async function chatStatus(c: Ctx) {
  const p = provider();
  if (p === 'service') {
    const s = await serviceStatus(c); const external = !!s?.external; const optedOut = external && !getProfile(c.userId).ai_assistant; const live = !!s?.llm && !optedOut;
    return { provider: p, engine: live ? 'model' : 'rules', model: s?.llm ?? null, service_up: !!s, on_device: !external, external_ai: external, note: live ? (external ? 'Your questions are sent to the configured model host to be interpreted. Your ledger stays on this server.' : null) : optedOut && s?.llm ? NEEDS_OPT_IN : s ? 'The assistant service is up but no model is configured or reachable (check ASSISTANT_PROVIDER, ASSISTANT_MODEL and its logs), so it answers with built-in rules.' : 'The assistant service is not reachable; the app falls back to built-in rules without chat history.' };
  }
  if (p === 'claude') { const on = llmConfigured() && getProfile(c.userId).ai_assistant; return { provider: p, engine: on ? 'claude' : 'rules', model: on ? CHAT_MODEL : null, service_up: false, on_device: false, external_ai: true, note: on ? 'Questions and the figures needed to answer them are sent to Anthropic.' : 'External AI is not enabled for you.' }; }
  return { provider: p, engine: 'rules', model: null, service_up: false, on_device: true, external_ai: false, note: null };
}
export async function answer(c: Ctx, message: string, conversationId?: string | null): Promise<ChatReply> {
  const p = provider();
  if (p === 'service') {
    const s = await serviceStatus(c);
    if (s?.external && !getProfile(c.userId).ai_assistant) { const l = localAnswer(c, message); return { reply: l.reply, engine: l.engine, tools_used: l.tools_used, conversation_id: null, note: NEEDS_OPT_IN }; }
    try { const r = await call<any>('assistant', '/v1/chat', { user: user(c), body: { message, conversation_id: conversationId ?? undefined }, timeoutMs: 120_000 }); return { reply: r.reply, engine: r.engine, tools_used: r.tools_used, conversation_id: r.conversation_id }; }
    catch (e) { if (e instanceof ServiceError && e.status < 500 && e.status !== 503) throw e; const l = localAnswer(c, message); return { reply: l.reply, engine: l.engine, tools_used: l.tools_used, conversation_id: null, note: 'The assistant service is unavailable, so this answer came from the built-in rules and was not saved to your chat history.' }; }
  }
  if (p === 'claude' && llmConfigured() && getProfile(c.userId).ai_assistant) {
    try { const r = await askClaude(c, [{ role: 'user', content: message }]); return { reply: r.reply, engine: r.engine, tools_used: r.tools_used, conversation_id: null }; } catch { /* fall through to rules */ }
  }
  const l = localAnswer(c, message); return { reply: l.reply, engine: l.engine, tools_used: l.tools_used, conversation_id: null };
}
export const conversations = {
  list: (c: Ctx) => call<{ items: any[] }>('assistant', '/v1/conversations', { user: user(c) }).catch(() => ({ items: [] as any[] })),
  get: (c: Ctx, id: string) => call<any>('assistant', `/v1/conversations/${encodeURIComponent(id)}`, { user: user(c) }),
  rename: (c: Ctx, id: string, title: string) => call('assistant', `/v1/conversations/${encodeURIComponent(id)}`, { user: user(c), method: 'PATCH', body: { title } }),
  remove: (c: Ctx, id: string) => call('assistant', `/v1/conversations/${encodeURIComponent(id)}`, { user: user(c), method: 'DELETE' }),
  removeAll: (c: Ctx) => call('assistant', '/v1/conversations', { user: user(c), method: 'DELETE' }).catch(() => null),
};
