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
| `relay/authority.ts`               | the one authority check of every relay route (`l2.resolve_authority`), and the editor roles of an `update_authority`          |
| `relay/l2.ts`                      | `POST /l2`: signer check against the op's editor authorities, per-DID windows, gate slot, one `custom_json`                   |
| `relay/queue.ts`                   | the root-post queue: enqueue, due-time estimate, scheduling pass and timer, dequeue, cancel                                   |
| `db/gateways.ts`                   | pool table, atomic slot claim/release, "next account"                                                                         |
| `db/identities.ts`                 | identity state, daily quota (atomic check-and-increment)                                                                      |
| `db/posts.ts`                      | what we relayed, for edit/delete ownership                                                                                    |
| `db/root-queue.ts`                 | `root_queue` rows: atomic state transitions, gate reservations                                                                |
| `db/l2-relays.ts`                  | `l2_relays`: relayed L2 transactions, the per-DID rate windows per budget (atomic take / complete / drop)                     |
| `db/haf.ts`                        | reads from the HAF apps and views (`l2.resolve_authority`; `authority_view`); a gate's comments, copied into `gate_comments`  |
| `chain/*`                          | wax chain, bridged comment / delete transactions, `register_gate`                                                             |
| `captcha.ts`                       | `CaptchaVerifier` interface; `none`, Cloudflare Turnstile                                                                     |
| `routes/*`, `app.ts`, `openapi.ts` | the HTTP surface                                                                                                              |

## Scheduling and intervals

hived enforces, per author: one root post per `HIVE_MIN_ROOT_COMMENT_INTERVAL` (5 min),
one reply per `HIVE_MIN_REPLY_INTERVAL_HF20` (3 s), five `custom_json` per block. A slot is
claimed with a single `UPDATE … WHERE last_x_at <= now() - interval RETURNING previous`, so
concurrent requests for the same account serialize in the database; a failed broadcast
restores `previous`. A request waits up to `LITE_GATEWAY_CLAIM_WAIT_MS` for a reply slot and
never for a root slot: a root post whose slot is taken is queued.

### Root-post queue

Decision "re-sign at dequeue" (implementation plan §0.3, §6 #5): the browser holds the key, so
the gateway never holds a long-lived attestation; it asks the client to sign when a gate is
reserved for it.

- **Enqueue** (`POST /post`): when the signed gate's root slot is taken and the pool's queue
  has fewer than `LITE_GATEWAY_ROOT_QUEUE_DEPTH` (50) entries and the estimated wait is at most
  `LITE_GATEWAY_ROOT_QUEUE_MAX_WAIT_S` (3600), the validated request is stored in `root_queue`
  and the answer is **202** `{ code: 'queued', queue_id, due_at, retry_after_s }`; otherwise
  `pool_busy` as before. `queue_id` is a random UUID: possession is the authorization. The
  post keeps its quota until it is posted, cancelled or expires (then it is refunded).
  `DEPTH=0` turns the queue off.
- **Order and estimate.** The queue is FIFO per pool by `created_at`. `due_at` is only an
  estimate: the pool's gates' slot streams (`last_root_post_at + k·interval`, from
  `ready_until` for a reserved gate) merged, and the entry's position-th slot taken. It is
  refreshed on every poll.
- **Scheduling.** A pass expires entries whose reservation (`sign_window_elapsed`) or wait
  (`wait_exceeded`) ran out, refunding their quota, then reserves every free gate of the pool
  for the oldest queued entries: `ready`, `gate_account`, `ready_until = now +
LITE_GATEWAY_QUEUE_SIGN_WINDOW_S` (120). It runs on every queue request and new root post
  for that pool, and every `LITE_GATEWAY_QUEUE_TICK_MS` (5000) over all pools, which also
  prunes finished entries older than `LITE_GATEWAY_QUEUE_RETENTION_H` (24). A pass holds the
  pool's row lock and locks the pool's gate rows before reading them; a root claim locks its
  gate row before checking for a reservation; so a reservation and a claim of the same gate
  are serialized. A partial unique index allows one `ready` entry per gate.
- **Reservation.** While it lasts, `claimGateway(gate, 'root')` refuses everyone but that
  entry (`available_in_s` = to `ready_until`), `GET /gates` shows `reserved_until`, and
  `GET /gates/next?kind=root` prefers unreserved gates (a reserved one is offered only when
  every gate of the pool is reserved, so a client can still sign and be queued).
- **Dequeue** (`POST /queue/:id/post`): the request re-signed for `gate_account` (same
  attester, same content hash) or `{}` to reuse the stored one if its attestation names that
  gate and expires more than 30 s ahead (else `queue_resign_required`). Then the normal root
  path through the reserved gate; the entry becomes `done`. A failed broadcast gives the slot
  back and leaves the entry `ready` until `ready_until`, so the client can retry. A post that
  completes after its entry expired or was cancelled is recorded `done` and logged (its quota
  was already refunded).
- **Cancel** (`DELETE /queue/:id`) from `queued` or `ready`: releases the reservation and
  refunds the quota. An unused reservation consumed no root slot, so the next entry gets the
  gate at once.

## State

`lite_gateway` is an ordinary schema on the HAF server, **not** a HAF context: nothing in it
derives from blocks, so it is never rewound. The service connects as `lite_gateway_owner`
with read grants on the app schemas. It depends on the apps being installed in the same
database (the installer tolerates their absence; `/health` reports `degraded`).

## Security model

- The service never holds lite keys. It verifies that the attestation recovers to a key in
  the posting authority being registered (first post) and re-derives the content hash over
  the exact bytes it will post, so it cannot put words in a user's mouth without breaking
  the attestation. A relayed L2 transaction (`POST /l2`) is broadcast as received, after its
  signatures were checked against the actor's current authority in `lite_account` (posting, or
  the edited role's editors for `update_authority`, owner for `link`; expired members do not
  count). The gateway does not judge an authority edit's member set: `lite_account` does.
- Graduation (`POST /graduate`) creates an L1 account only with the keys carried inside the
  lite account's owner-signed `link`, and answers with them; neither a relay in front of the
  gateway nor the gateway can substitute keys without breaking that signature, and lite_account
  links the lite name only to an account created with them. One account per DID: a creation
  recorded in `lite_gateway.graduations` refuses the next.
- Secrets: the gate accounts' **posting** keys, which can post and vote as the gate but not
  move funds; and, when graduation is configured, the **creator account's active key**
  (`LITE_GATEWAY_CREATOR_ACTIVE_WIF`). That key has active authority over the creator and,
  through the creator's `account_auths` entry on each pool account's active authority, over
  every pool account. Whoever controls the service process can therefore spend the creator's
  HIVE and claimed-account credits, transfer, convert and power down every pool account's
  funds, and replace their active and posting authorities and memo keys (not their owner
  keys). The daily cap, the per-DID rules and the treasury's fixed
  destination bound what the service does on its own, not what a compromised process can do:
  keep the creator's balance near the treasury buffer, and the process and its environment
  as protected as an active key.
- Abuse brakes: in-process IP/client rate limit (`LITE_GATEWAY_RATE_LIMIT_IP` / `_CLIENT` /
  `_WINDOW_S`; the IP is the left-most `X-Forwarded-For` entry, which the edge must normalise:
  README, "Client address"), per-identity daily quota, bans (`identities.banned_at`, set by an operator
  for now), CAPTCHA at registration, and for `POST /l2` an app/method allow-list
  (`LITE_GATEWAY_L2_APPS`) and per-DID windows counted in the database (`LITE_GATEWAY_L2_RATE`,
  and `LITE_GATEWAY_AUTHORITY_RATE` for `update_authority`).

## Testing

- Unit: config, schemas, validation, captcha, rate limit, HTTP surface with fakes (vitest).
- Schema: `service/test/db.integration.test.ts` against any PostgreSQL with
  `db/install_app.sh` applied (CI runs it on a throwaway postgres).
- End to end: `tests/e2e/test_lite_gateway.py` under the HAF test-tools harness
  (`scripts/run_e2e_test.sh`, mirrors `lite_posts/scripts/run_e2e_test.sh`): hived + HAF +
  the three apps + the gateway from a built image, driven by `service/src/cli/client.ts`.
  Covers startup `register_gate`, `/reply` (first post registers the identity), `/post`,
  the root-post queue (hived's root interval shortened to 20 s: a queued post the client
  re-signs, a cancelled one, an expired one), name availability, `/sync-status`, `/edit`
  (new attested version), `/delete` through `delete_comment` and through the tombstone
  fallback, and `/l2` (a relayed lite_social `follow` on chain as sent; replay, wrong key,
  `did:hive` actor, unlisted method, per-DID limit), and authority edits through `/l2` with
  `GET /names/{name}/authority` (root enrolment, devices with `expires`, expiry, sign-out,
  the authority window).
