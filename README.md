# Ledgerly

Personal finance for India and beyond: accounts, cards, UPI, budgets, goals with auto-save, bills, debt, net worth, offers, credit score, bank linking through the Account Aggregator framework, and an AI assistant whose model you choose in `.env` (or none).

**Project page (use case, features, architecture):** https://sadiqgpasha89.github.io/Personal-Finance-Management-App/

```
app/                 core: Next.js UI + REST API + ledger
services/aggregator  Account Aggregator (FIU) client + sandbox AA
services/bureau      credit report + analysis (sandbox provider)
services/assistant   model of your choice (Ollama / OpenAI-compatible) + conversation history (SQLite)
services/scheduler   timed jobs
packages/shared      service auth, HTTP helpers, language helpers
deploy/              Dockerfiles, docker-compose, .env.example
docs/                ARCHITECTURE.md  (and app/docs: the Intelligence Guide PDF)
```

## Run it locally

```bash
(cd app && npm install)           # the services have no dependencies
(cd app && npm run build)
npm run dev:all -- --prod         # core :3100 + aggregator :3201 + bureau :3202 + assistant :3203 + scheduler :3204
```

Open http://localhost:3100, register, load the demo data, then try **Bank links** (sandbox OTP `123456`), **Cards**, **UPI**, **Credit score** and the **Assistant**.

## Choose the assistant's model (`.env`)

The assistant works out of the box with built-in rules and no model. To use a language model, copy `.env.example` to `.env` in the repo root and set the lines below (`npm run dev:all` loads it; for Docker use `deploy/.env`, see `deploy/.env.example`):

| `ASSISTANT_PROVIDER` | What it uses | Also set |
|---|---|---|
| *(unset)* | Built-in rules, no model. Nothing leaves your machine. | |
| `ollama` | A model served by [Ollama](https://ollama.com) on your machine, e.g. after `ollama pull qwen2.5:7b` | `ASSISTANT_MODEL=qwen2.5:7b` |
| `openai` | Any OpenAI-compatible API: OpenAI, LM Studio, vLLM, OpenRouter, Groq, ... | `ASSISTANT_MODEL`, `ASSISTANT_API_KEY`, `ASSISTANT_BASE_URL` if not OpenAI, and `ALLOW_EXTERNAL_AI=1` for hosted ones |
| `anthropic` | Claude, called by the core app | `ANTHROPIC_API_KEY`, `ALLOW_EXTERNAL_AI=1`, optional `LEDGERLY_CHAT_MODEL` |

```bash
cp .env.example .env
# edit .env, for example:
#   ASSISTANT_PROVIDER=ollama
#   ASSISTANT_MODEL=qwen2.5:7b
npm run dev:all -- --prod
```

For a hosted model the `.env` lines are `ASSISTANT_PROVIDER=openai`, `ASSISTANT_MODEL=gpt-4o-mini`, `ASSISTANT_API_KEY=...` and `ALLOW_EXTERNAL_AI=1`. The `.env` file is git-ignored; never commit a key.

Safety rails: a hosted model is refused unless `ALLOW_EXTERNAL_AI=1`, each user must also opt in under **Profile > Privacy choices**, the model only picks an intent and copies phrases (dates, tool calls and answer text come from code and your verified data), and if the model is unreachable the assistant falls back to the built-in rules. `cd services/assistant && node src/eval.ts` scores a model on a set of sample questions.

Tests: `npm run test:all` (shared + 4 services with `node --test`, core with Vitest). With the stack running, `python3 scripts/e2e-smoke.py` exercises all services together.

Roles: `owner`, `editor` and `viewer`; the permission matrix is in `app/src/lib/permissions.ts` and documented in `docs/ARCHITECTURE.md` (every route declares a class, viewers are read-only, only owners change workspace settings).

Service identity: each service signs its calls with its own Ed25519 key and trusts the others only by public key; there is no shared secret. `npm run dev:all` makes throw-away keys on every run. For Docker run `node scripts/gen-service-keys.mjs` once (writes `deploy/keys/`, git-ignored) before `docker compose up`. Details and threat model: `docs/ARCHITECTURE.md`.

Production: see `docs/ARCHITECTURE.md` and `deploy/docker-compose.yml`. Nothing here is a real bank, bureau or payment integration until you configure one (see "What is real and what is a sandbox").

