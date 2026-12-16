# Continuous integration

`.github/workflows/ci.yml` runs on every pull request and every push to `main` (and on demand). A failure in any job fails the run. Jobs have read-only repository permissions and use no secrets.

| Job | What it gates |
|---|---|
| `verify` | Clean `npm ci`; typecheck of the core (`npm run typecheck`) and of the shared package and all services (`tsconfig.services.json`); then every suite via `scripts/test-all.mjs`: core (vitest), shared, aggregator, bureau, assistant, scheduler (node:test). JUnit reports are uploaded on success and failure. |
| `build` | `next build` of the core. |
| `e2e` | Starts core and all four services from a production build and runs `scripts/e2e-smoke.py`: registration, ledger operations, bank consent and import (sandbox AA), idempotent re-sync, sample credit report, assistant answering from read-only tools (and leaving the ledger unchanged when asked to change it), goal scheduling, account deletion with its per-store report. |
| `compose` | Resolves the Compose file, checks the topology rules in `scripts/check-compose.mjs`, builds all five images, brings the stack up and waits for every health check, then runs the same smoke test against the deployed containers. |
| `security` | `npm audit` (fails on high or critical; the JSON report is uploaded) and gitleaks secret scanning of the full history. |

Linting: no linter is configured in this repository, so typechecking is the static gate. Adding one is a separate change.

## Where each risk is tested

| Risk | Tests |
|---|---|
| AA consent, signed webhook, FI fetch and decrypt, revocation (contract) | `services/aggregator/src/aggregator.test.ts`, `revocation.test.ts`, `live-trust.test.ts` with payload fixtures in `services/aggregator/fixtures/live/`, `erase.test.ts` |
| Bureau partner request and response (contract) | `services/bureau/src/contract.test.ts` with fixtures in `services/bureau/fixtures/partner/` |
| Bank-sync idempotency and concurrency | `app/src/lib/aa-import.test.ts`, `aa-migration.test.ts`, `consent-revocation.test.ts` |
| Bureau enquiry cooldowns, limits, restart, concurrency | `services/bureau/src/bureau.test.ts` |
| Scheduler retries | `services/scheduler/src/scheduler.test.ts`, `app/src/lib/deletion.test.ts` (deletion retries) |
| Internal service-token authorisation | the identity-matrix test in every service and `app/src/lib/permissions.test.ts`, `integrations.test.ts` |
| Deletion and retention | `app/src/lib/deletion.test.ts`, the `e2e` job |
| Compose topology (internal network, one public port, one key per service, no secrets in environment, read-only containers, healthy dependencies) | `scripts/check-compose.mjs` |

## Run the same checks locally

```sh
cd app && npm ci && npm run typecheck && cd ..
app/node_modules/.bin/tsc -p tsconfig.services.json
node scripts/test-all.mjs                       # set TEST_REPORT_DIR=reports/tests for JUnit files
cd app && npm run build && cd ..
node scripts/dev-all.mjs --prod &               # then:
python3 scripts/e2e-smoke.py                    # stop the stack afterwards (it leaves a next-server process)
node scripts/gen-service-keys.mjs deploy/keys && cp deploy/.env.example deploy/.env
docker compose -f deploy/docker-compose.yml --env-file deploy/.env config --format json > /tmp/resolved.json
node scripts/check-compose.mjs /tmp/resolved.json
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build --wait
```

## What CI does not prove

CI never holds live partner credentials. The Account Aggregator and bureau paths are tested against locally generated keys, the built-in sandbox and recorded synthetic fixtures. Passing CI says nothing about a real partner.

## Live partner certification (manual, outside CI)

1. Get UAT/sandbox access, keys and certificates from the AA and the bureau partner, and their current API and signature specifications.
2. Configure a non-production deployment as in `docs/AA-LIVE.md`. Startup validation must pass with the partner's real keys.
3. Run through the partner's certification scenarios: consent approval, rejection, expiry, pause/resume, revocation from both sides, FI fetch with their key material, and webhook delivery with their signing keys. Capture real (sanitised) payloads and add them as fixtures so the contract tests cover them from then on.
4. For the bureau: a single real enquiry with a test identity, confirming the idempotency header is honoured, the response maps to the tradeline shape, and the cooldown and limits behave.
5. Record who ran it, when, with which partner environment and versions, and the results. Keep real credentials in the deployment's secret store only, never in the repository or in CI.
