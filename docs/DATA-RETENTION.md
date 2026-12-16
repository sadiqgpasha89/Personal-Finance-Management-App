# Data inventory, deletion and retention

**The retention periods below are configurable defaults, not legal advice.** The operator must set them with their own legal and regulatory advice and may need different values (for example for Account Aggregator or credit-information obligations).

## Matrix

| Store | Data | On account deletion | Kept for | Why |
|---|---|---|---|---|
| Core DB | users, memberships, sessions, profiles | Erased | - | The person's account |
| Core DB | workspaces and everything keyed to them (accounts, transactions, budgets, goals, cards, rules, notifications, saved credit reports, FX overrides, ...) | Erased (foreign-key cascade plus a sweep of every table with `workspace_id` / `user_id` / `actor_id`) | - | The person's data |
| Core DB | `credit_consents` | **Anonymised, retained**: user id, workspace id, request key and report links removed; consent text version, time and outcome kept | `CONSENT_EVIDENCE_RETENTION_DAYS` (365) | Evidence that a request had consent |
| Core DB | `audit_log` | Activity history **erased**. Entries for bank links and credit reports are **anonymised and retained** (actor, workspace, entity id removed; only type, time and state change kept). One `account deleted` entry is added with no identifiers | `AUDIT_EVIDENCE_RETENTION_DAYS` (365) | Evidence of how consents were handled |
| Core DB | `deletion_jobs` | Receipt for the person, holds the retry state | `DELETION_RECEIPT_RETENTION_DAYS` (90); the consent list in it is dropped once finished | So the person can check the outcome; also stops user ids being reused |
| Core DB | `legal_holds` | Deletion is refused (HTTP 423) while a hold exists | until the operator lifts it | Legal hold. Managed by the operator directly in the database |
| Aggregator service | `consents`, `consent_events`, `webhook_receipts` | Consents are first withdrawn with the AA. Only when all are confirmed withdrawn/rejected/expired are the rows **anonymised and retained**; mobile mask and event detail removed | `CONSENT_EVIDENCE_RETENTION_DAYS` | Consent lifecycle evidence. Purged by `/v1/retention/purge` |
| Bureau service | `enquiries` ledger | Stored report, PAN last 4 and birth year **erased** immediately; the bare counters stay | 31 days | Enforces cooldown and monthly limits |
| Assistant service | conversations, messages | **Erased** (must be confirmed; retried until it is) | - | The person's data |
| Backups | everything above as of backup time | Cannot be edited per person; age out | `BACKUP_RETENTION_DAYS` (35) | Operational recovery |

## Workflow (`app/src/lib/deletion.ts`)

1. Refuse if a legal hold exists. Otherwise record a job with every step `pending`.
2. Withdraw each active bank consent with the aggregator. A consent the AA does not confirm is reported as `manual` with the AA handle and masked mobile so the person can revoke it in their AA app.
3. Ask the assistant and bureau services to erase. Failures leave the step `pending`.
4. Anonymise the aggregator records, only once all consents are confirmed withdrawn.
5. Erase local data in one transaction and anonymise/retain the evidence rows.
6. Return the report. `complete` is true only when every step is done or retained. Otherwise the job is `INCOMPLETE`, and the scheduler's `run-due` retries it (up to `DELETION_MAX_ATTEMPTS`, default 10) before marking it `NEEDS_ATTENTION`.

The person is removed locally even when another service is unavailable, because they asked to be deleted; the report and the retries make the remaining work visible. The report is also available without signing in at `GET /api/deletion/<receipt>` (the receipt is an unguessable token) and the policy at `GET /api/deletion-policy`.

## Notes and limits

* New users never receive the id of a deleted user (`createUser` starts above the highest id in `deletion_jobs`), so a pending retry can only ever act on the person who asked.
* Legal holds have no UI; they are an operator database change.
* Retained rows are removed by `run-due`, so the scheduler must be running.
* Verified with tests against stand-ins for the other services, not against live ones.
