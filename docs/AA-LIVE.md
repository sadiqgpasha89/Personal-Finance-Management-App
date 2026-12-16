# Account Aggregator: live-mode trust

Live mode (`AGGREGATOR_MODE=live`) refuses to start unless every item below is valid. The check runs once at startup and reports **all** problems together. Sandbox mode keeps its generated keys and shortcuts; the two never share key material.

## Required configuration

| Variable | Requirement |
|---|---|
| `FIU_PRIVATE_KEY_PEM` | RSA private key, 2048 bits or more. It must not be the key in the sandbox `fiu-key.json`. Live mode never reads or writes that file. |
| `AA_PUBLIC_KEY_PEM` | One or more AA public keys or X.509 certificates (concatenated PEM). Certificate validity dates are checked. It must not equal the FIU's own key. |
| `FIU_API_KEY`, `FIU_ID` | Issued by the AA partner. The sandbox defaults are rejected. |
| `FIU_KEY_ID` | Optional key id sent in signatures; defaults to a fingerprint of the public key. |
| `AA_BASE_URL`, `PUBLIC_URL` | `https://` only. |
| `AA_REDIRECT_TEMPLATE` | `https://` and containing `{handle}` and `{redirect}`. |
| `ALLOWED_REDIRECT_ORIGINS` | Non-empty, `https://` origins only. |

## What is verified at runtime

* **Consent artefact:** every fetch checks the AA signature (RS256 only; `alg: none` and other algorithms are refused) against the trusted AA keys **before** `/FI/request` is sent. Failure gives `502 bad_consent_signature`. There is no mode without verification.
* **Webhook** `POST /v1/webhooks/aa/consent`, in this order:
  1. signature over the exact raw bytes against the trusted AA keys (401 `bad_signature`; nothing is stored for unauthenticated requests);
  2. strict ReBIT envelope validation and a ±5 minute timestamp window (400);
  3. replay protection: `txnid` is the primary key of `webhook_receipts`; a repeat is acknowledged and changes nothing; receipts are kept 7 days;
  4. correlation by consent handle (404 for unknown, 409 if the consent id differs), the receipt stores the consent row, user and workspace;
  5. state-machine check (409 for impossible moves). A consent in `REVOKE_PENDING` or `REVOCATION_FAILED` can only become `REVOKED`; terminal states never reopen.
  Every accepted notification is acknowledged with the ReBIT `{ver, timestamp, txnid, response: "OK"}`.

## Key rotation

**FIU key (ours).** Generate a new RSA key, register its public half with the AA partner, deploy it as `FIU_PRIVATE_KEY_PEM` (and set `FIU_KEY_ID` if the partner assigns one) once the AA accepts it, then ask the AA to retire the old key. Restart the aggregator; startup validation will reject a weak or sandbox key.

**AA certificate rollover.** Put the new and current AA keys/certificates together in `AA_PUBLIC_KEY_PEM` (new one appended). Both verify while both are present, and startup logs a rollover warning. After the AA has switched signing keys and in-flight notifications have drained (at least the 5 minute window), remove the old one and restart. An expired certificate in the list fails startup, so remove retired certificates before their end date.

## Not verified here

Everything above is exercised against locally generated keys and fixtures in `services/aggregator/fixtures/live/`. No real AA partner endpoint, certificate chain or signature format variant has been tested, so confirm against the partner's UAT before relying on it.
