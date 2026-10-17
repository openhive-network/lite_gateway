# Architecture

```
browser (@hiveio/lite-account)             lite_gateway service                     Hive
  build + sign L2 txs  ──POST /reply──▶  validate → quota → claim gate slot ──▶  broadcast
                                          │                                       comment + custom_json(s)
                                          ▼                                       signed by the gate account
                                   PostgreSQL (HAF server)
                                   ├─ lite_gateway.*   service state (this repo)
                                   ├─ lite_account.*   HAF app: lite registry + authority   (read)
                                   ├─ lite_posts.*     HAF app: gates, bridged posts        (read)
                                   └─ hive.*           HAF views (accounts, blocks)         (read)
```

## Modules (`service/src`)

| Module                             | Role                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `config.ts`                        | environment → `GatewayConfig`; pool keys from the keys file                                                                   |
| `schema.ts`                        | zod shape checks for the three request bodies                                                                                 |
| `relay/validate.ts`                | semantics: wraps the package's pure `validateLiteReply`; `retract_post` validation                                            |
| `relay/service.ts`                 | the orchestration: gate binding, ban, registration policy, quota, slot claim, broadcast, bookkeeping, compensation on failure |
| `db/gateways.ts`                   | pool table, atomic slot claim/release, "next account"                                                                         |
| `db/identities.ts`                 | identity state, daily quota (atomic check-and-increment)                                                                      |
| `db/posts.ts`                      | what we relayed, for edit/delete ownership                                                                                    |
| `db/haf.ts`                        | reads from the HAF apps and views                                                                                             |
| `chain/*`                          | wax chain, bridged comment / delete transactions, `register_gate`                                                             |
| `captcha.ts`                       | `CaptchaVerifier` interface; `none`, Cloudflare Turnstile                                                                     |
| `routes/*`, `app.ts`, `openapi.ts` | the HTTP surface                                                                                                              |

## Scheduling and intervals

hived enforces, per author: one root post per `HIVE_MIN_ROOT_COMMENT_INTERVAL` (5 min),
one reply per `HIVE_MIN_REPLY_INTERVAL_HF20` (3 s), five `custom_json` per block. A slot is
claimed with a single `UPDATE … WHERE last_x_at <= now() - interval RETURNING previous`, so
concurrent requests for the same account serialize in the database; a failed broadcast
restores `previous`. A request waits up to `LITE_GATEWAY_CLAIM_WAIT_MS` for a reply slot and
never for a root slot (the client is told `retry_after_s`; the queue in `root_queue` is the
planned follow-up).

## State

`lite_gateway` is an ordinary schema on the HAF server, **not** a HAF context: nothing in it
derives from blocks, so it is never rewound. The service connects as `lite_gateway_owner`
with read grants on the app schemas. It depends on the apps being installed in the same
database (the installer tolerates their absence; `/health` reports `degraded`).

## Security model (unchanged from v0)

- The service never holds lite keys. It verifies that the attestation recovers to a key in
  the posting authority being registered (first post) and re-derives the content hash over
  the exact bytes it will post, so it cannot put words in a user's mouth without breaking
  the attestation.
- The gate accounts' **posting** keys are the only secrets; they can post and vote as the
  gate but not move funds.
- Abuse brakes: in-process IP/client rate limit (`LITE_GATEWAY_RATE_LIMIT_IP` / `_CLIENT` /
  `_WINDOW_S`), per-identity daily quota, bans (`identities.banned_at`, set by an operator
  for now), CAPTCHA at registration.

## Testing

- Unit: config, schemas, validation, captcha, rate limit, HTTP surface with fakes (vitest).
- Schema: `service/test/db.integration.test.ts` against any PostgreSQL with
  `db/install_app.sh` applied (CI runs it on a throwaway postgres).
- End to end: `tests/e2e/test_lite_gateway.py` under the HAF test-tools harness
  (`scripts/run_e2e_test.sh`, mirrors `lite_posts/scripts/run_e2e_test.sh`): hived + HAF +
  the three apps + the gateway from a built image, driven by `service/src/cli/client.ts`.
  Covers startup `register_gate`, `/reply` (first post registers the identity), `/post`,
  `pool_busy`, name availability, `/sync-status`, `/edit` (new attested version), `/delete`
  through `delete_comment` and through the tombstone fallback.
