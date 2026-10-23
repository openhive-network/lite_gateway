# Gateway HTTP contract

The authoritative document is the OpenAPI served at `GET /` (`service/src/openapi.ts`). This
is the narrative version.

## Who signs what

A bridged comment is identified on L1 by **(gate account, permlink)**. The lite user's
`attest_post` names both, so the client must know which gate account will post _before_ it
signs. The protocol is therefore:

1. `GET /gates/next?kind=reply|root` → `{ account, available_in_s }` (or the v0 `GET /info`
   → `gate_account`, which is the next reply gate).
2. The client builds the request with `@hiveio/lite-account` (`buildLiteReplyRequest` with
   `gateAccount` = that account) and signs `attest_post` with its posting key.
3. `POST /reply` or `POST /post`. The service holds the key for the named account or answers
   `wrong_gateway` (409). If that account posted too recently it waits briefly for a reply
   slot; a root post is **queued** (202, see below), or refused with `pool_busy` (503,
   `retry_after_s`) when the queue is full, the wait too long or the queue is off.

Nothing in the request chooses "a gateway": the request _is_ bound to one account, and that
binding is permanent for edits and deletes.

L2 operations that are not comments (lite_social: follow, mute, reblog, subscribe,
set_profile, …) are different: the lite account signs the whole L2 transaction with its posting
key, and the gate account only carries it. `POST /l2` relays it as ONE `custom_json` signed by
whichever gate of the default pool is free; nothing in the transaction names the gate.

- **Lite signers** (`args.actor = did:lite:<name>`): the gateway broadcasts for them (they have
  no RC).
- **L1 signers** (`did:hive:<name>`, e.g. an L1 account following a lite account): they sign
  and broadcast their own `custom_json` with their own posting key. The gateway never relays a
  `did:hive` actor (`wrong_signer`).
- **Hive-signed methods** (`community_set_role`, `community_mute_post`) are never relayable.

Authority edits (`lite_account.update_authority`: enrol a passkey-derived owner key, add,
renew or sign out a device's posting key) take the same route: the lite account signs with
the key the edited role's editors allow, and the gateway carries it.

## Endpoints

| Method | Path                               | Purpose                                                                             |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------- |
| GET    | `/` , `/openapi.json`              | OpenAPI document                                                                    |
| GET    | `/info` (alias `/api/lite-reply`)  | chain id, app namespace, pools, CAPTCHA policy, limits, `gate_account`              |
| GET    | `/gates`                           | pool accounts and slot state                                                        |
| GET    | `/gates/next?kind=&pool=`          | account to sign for next                                                            |
| GET    | `/names/{name}/availability`       | lite + L1 grammar, lite registry, L1 accounts                                       |
| GET    | `/names/{name}/authority`          | a lite account's current authority per role, members with `expires` / `meta`        |
| POST   | `/reply` (alias `/api/lite-reply`) | relay a reply                                                                       |
| POST   | `/post`                            | relay a root post (`parent_author` '', `parent_permlink` = community or first tag)  |
| POST   | `/edit`                            | re-post with new content + new attestation, same account and permlink               |
| POST   | `/delete`                          | `delete_comment` + `retract_post`; tombstone blank-edit when L1 refuses the delete  |
| POST   | `/l2`                              | relay a lite-signed L2 transaction (lite_social, update_authority) as `custom_json` |
| GET    | `/queue/{id}`                      | state of a queued root post                                                         |
| POST   | `/queue/{id}/post`                 | post a `ready` queued root post (re-signed request, or `{}`)                        |
| DELETE | `/queue/{id}`                      | cancel a queued root post                                                           |
| GET    | `/health`                          | database, app schemas, hived, per-pool posting readiness                            |
| GET    | `/sync-status`                     | `{ last_block_num, last_block_time }` of the `lite_posts` context                   |

Request and response bodies for `/reply` are byte-compatible with the Denser v0 relay
(`LiteReplyRequest` / `LiteReplyResponse` in `@hiveio/lite-account`); `captcha_token` is the
one new optional field.

## Error codes

v0 codes: `invalid_request`, `content_mismatch`, `bad_signature`, `rate_limited`,
`permlink_taken`, `broadcast_failed`, `relay_unavailable`.

New: `pool_busy` (503 + `retry_after_s`), `quota_exceeded` (429), `banned` (403),
`wrong_gateway` (409), `not_owner` (403), `not_found` (404; also an unknown name's authority), `name_taken` (409),
`captcha_required` / `captcha_failed` (400), `edits_disabled` (501), `queue_not_ready` (409),
`queue_resign_required` (409), `queue_expired` (410). `queued` (202) is not an error.

`POST /l2` only: `too_large` (413), `app_not_relayed` (403), `method_not_relayed` (403),
`mixed_actors` (400), `wrong_signer` (400), `auth_failed` (403); its per-DID `rate_limited`
(429) carries `retry_after_s`.

## Relaying L2 transactions (`POST /l2`)

Body: `{ "tx": <signed L2 transaction>, "client_id"?: "…" }`, the transaction as the L2
framework defines it (`app`, `version`, `operations[]`, `expiration`, `nonce?`,
`signatures[]`). `@hiveio/lite-account` builds it: `buildSocialOp(method, args)`,
`signL2Operations(ops, postingWif, app, expiration, chainId)`, then `relayL2(gateway, tx)`.

Checked in this order, all before anything is broadcast or counted:

1. at most 16 KiB of JSON and 10 operations (`too_large`);
2. `tx.app` is in the allow-list (`app_not_relayed`) and every method is listed for it
   (`method_not_relayed`). `GET /info` → `limits.l2.apps`. Default
   (`LITE_GATEWAY_L2_APPS` unset): `lite_social` with its lite-signed methods, under the
   deployment's namespace (posts app `lite_posts_test` → `lite_social_test`), and
   `update_authority` under the deployment's account app id (`LITE_GATEWAY_ACCOUNT_APP`);
3. every operation's actor is the same `did:lite:<name>`: `args.actor`, or for
   `update_authority` (args `{ name, role, authority }`) `did:lite:<args.name>`
   (`wrong_signer` for a `did:hive` actor, `mixed_actors`, `invalid_request` for anything else,
   including an `update_authority` without `args.role`); `expiration` within
   `max_expiration_minutes` (`invalid_request`);
4. the signatures, recovered over the L2 digest of the transaction as received, satisfy, for
   every operation, one of the authorities allowed to sign it, **current** as the
   `lite_account` app has indexed them: direct key members with weight ≥ threshold
   (`auth_failed`). A social operation needs the **posting** authority. An `update_authority`
   needs the edited role's editors (`lite_account.editor_roles_for`): **owner** for `owner`
   and `posting`, the declared editor roles for an app-defined role (`invalid_request` for a
   role lite_account does not know); for `posting` the **posting** authority is accepted too.
   The gateway does not interpret the member set: lite_account applies a posting-signed
   posting edit only when it is the signers removing themselves and records any other as an
   `auth_failed` receipt. A key member whose `expires` is at or before the time of
   lite_account's head block does not count. An authority met only through account members,
   or an account registered moments ago and not indexed yet, is refused;
5. a ban (`banned`), the client brake (`LITE_GATEWAY_RATE_LIMIT_IP` / `_CLIENT`, shared with the
   other relay routes) and the per-DID limit: `LITE_GATEWAY_AUTHORITY_RATE` (default 10 per
   3600 s, `limits.l2.authority_rate`) for a transaction carrying `update_authority`,
   `LITE_GATEWAY_L2_RATE` (default 30 per 600 s, `limits.l2.rate`) for every other one; the two
   windows are separate (`rate_limited` + `retry_after_s`). No CAPTCHA: the account passed it
   at registration.

Then a gate is taken as for a reply (the default pool's next account, its reply slot: hived's
per-author `custom_json` budget is shared with replies and their attestations) and ONE
`custom_json` is broadcast: `id = tx.app`, `required_posting_auths = [gate]`,
`json = JSON.stringify(tx)` where `tx` is the parsed body's own object. **Pass-through rule:**
the gateway does not rebuild the transaction: fields it does not know and key order are kept,
and for JSON sent without insignificant whitespace the `json` is the request's `tx` text byte
for byte. Re-serialisation is harmless in any case: the signatures cover the JCS
(RFC 8785) canonical form of the signed fields, which the L2 framework recomputes from the
parsed `json`, and the gateway verifies the signatures over exactly the object it broadcasts.

Answer: **202** `{ ok: true, trx_id, gate, app }`. Each relay is recorded in
`lite_gateway.l2_relays (did, app, methods, budget, gate, trx_id, relayed_at)`, the audit log
and the per-DID windows (`budget` = `l2` or `authority`). Replays are not the gateway's
business: the same signed transaction relayed twice is broadcast twice, and the app's receipt
(`l2_seen_digests`) refuses the duplicate.

## Lite account authority (`GET /names/{name}/authority`)

Public, `cache-control: public, max-age=3`. From `lite_account.authority_view(name)`, the
current version of every role:

```json
{
  "ok": true,
  "name": "brave-otter-4823",
  "roles": {
    "owner": {
      "weight_threshold": 1,
      "members": [
        {
          "type": "secp256k1",
          "value": "STM…",
          "weight": 1,
          "expires": null,
          "meta": { "kind": "passkey", "signer": "https://signer.hive.blog" },
          "effective_until": null,
          "active": true
        }
      ]
    },
    "posting": {
      "weight_threshold": 1,
      "members": [
        {
          "type": "secp256k1",
          "value": "STM…",
          "weight": 1,
          "expires": "2026-11-20T12:00:00",
          "meta": { "kind": "device", "signer": "https://signer.hive.blog", "label": "Chrome on Mac" },
          "effective_until": "2026-11-20T12:00:00",
          "active": true
        },
        { "account": "did:hive:alice", "weight": 1, "effective_until": null, "active": true }
      ]
    }
  },
  "head_block_time": "2026-10-23T12:00:00"
}
```

A member that expired but was not rotated out yet is listed with `active: false` (it no longer
counts; `effective_until` is its `expires`). Times are UTC, seconds, no zone; `head_block_time`
is lite_account's head block. An unknown name answers 404 `not_found`.

`@hiveio/lite-account` reads it with `readAuthority(gateway, name)` and builds the edits from
that answer (so a client never guesses the member set), each ready for `signL2Transaction` and
`relayL2`:

| Builder                                                  | Role    | Result                                                                   | Sign with             |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------ | --------------------- |
| `enrollRoot({ name, current, rootKey, backupKey? })`     | owner   | root key (+ backup), weight 1, threshold 1, `meta.kind` passkey / backup | the current owner     |
| `addDevice({ name, current, deviceKey, expires, meta })` | posting | current members + the key with its `expires` / `meta`                    | owner                 |
| `renewDevice({ name, current, deviceKey, expires })`     | posting | same members, that key's `expires` replaced                              | owner                 |
| `removeDevice({ name, current, deviceKey })`             | posting | current members minus the key (sign-out)                                 | the device key itself |

`meta` is provenance only (`kind`, `signer` origin, `label`), never a credential id; account
members of the edited role are restated unchanged.

## Root-post queue

hived allows one root post per author per 5 minutes, so with a small pool root posts queue.

1. `POST /post` answers 202
   `{ ok: false, code: 'queued', queue_id, due_at, retry_after_s, message }`. Keep `queue_id`
   private: it is the only credential for the entry.
2. Poll `GET /queue/{queue_id}` (every `retry_after_s`, capped): `state` is `queued`
   (`position`, `due_at`), `ready` (`gate_account` reserved until `ready_until`), `done`
   (`trx_id`, `l1_author`, `permlink`), `expired` or `cancelled` (`reason`:
   `sign_window_elapsed` | `wait_exceeded` | `cancelled`). Unknown id: 404 `not_found`.
3. When `ready`: `POST /queue/{queue_id}/post` with `{}` (the gateway reuses the queued
   request if its attestation names `gate_account` and has more than 30 s left, else
   `queue_resign_required`) or with the request re-signed for `gate_account` — same
   attester, exactly the same comment. The answer is the usual `RelayOk`. A failed broadcast
   leaves the entry ready until `ready_until`, so it can be retried once.
4. `DELETE /queue/{queue_id}` cancels a `queued` or `ready` entry and refunds its quota.

`waitForLiteQueue()` in `@hiveio/lite-account` does steps 2–3 (`postLiteRootPost()` returns
the ticket instead of throwing). `GET /info` → `limits.root_queue: { depth, max_wait_s,
sign_window_s }`; `depth: 0` means this gateway never queues.

## Edits and deletes

- The request names the post by `l1_author` + `permlink`; the service must hold that
  account's key and must have relayed that post for the same lite account.
- Until the service resolves authority against the `lite_account` app, the edit or delete
  must be signed by the **same device key** that signed the post's attestation.
- Edits and deletes consume the account's _reply_ interval only (hived throttles new root
  posts, not edits). `lite_posts` treats an edit as a new version, current once the lite
  account attests it (the edit's `attest_tx`).
- Deletes carry `retract_post` so the intent is on chain whatever L1 does. hived refuses
  `delete_comment` for a comment with replies, with net-positive votes, or after payout; the
  service then falls back to ONE transaction that blank-edits the comment to the **tombstone**
  (`tombstoneContent()` in the package: same parent, title `''`, body `[deleted]`, tags `[]`;
  the json_metadata marker gains `deleted: true`) carrying the same `retract_post` and the
  optional `tombstone_attest_tx`. With it, the tombstone is the lite account's current attested
  version; without it, the tombstone is unattested gate content (non-current), the lesser path.
  The response's `mode` is `l1_delete` or `tombstone`. Posts relayed before the gateway
  recorded parents (migration 0002) cannot be tombstoned: their L1 refusal is returned as
  `broadcast_failed`.
- `LITE_GATEWAY_ENABLE_EDITS` (default `true`) is the operator kill switch: `false` answers
  `edits_disabled` (501) on both routes.

## Health and the posting preflight

`GET /health` answers in one round trip from the database and a cached hived probe:

```json
{
  "status": "ok",
  "database": true,
  "apps": { "lite_account": true, "lite_posts": true },
  "gateways": 1,
  "hived": { "ok": true, "head_block_age_s": 4, "stale": false },
  "pools": {
    "default": {
      "reply": { "ready": true, "available_in_s": 0 },
      "root": {
        "ready": false,
        "available_in_s": 212,
        "queue_len": 3,
        "queue_depth": 50,
        "can_queue": true,
        "queue_wait_s": 815
      }
    }
  }
}
```

- `database`, `apps`, `gateways` (enabled gate accounts) are what haf_api_node's healthchecks
  read; they keep their meaning.
- `hived`: the hived API the relay broadcasts through (`LITE_GATEWAY_HIVE_API`), probed with
  `get_dynamic_global_properties` at most every 15 s, never on the request path (a request
  returns the last result and starts a new probe when it is older). `head_block_age_s` is as
  of that probe; `stale` (head older than 60 s) is reported but does not degrade `status`.
  `ok: false` carries `error`.
- `pools.<pool>` for every pool in the configuration, computed from the same selection as
  `GET /gates/next`: `reply.ready` / `root.ready` — a gate of the pool takes that kind of post
  now (`available_in_s` 0; `null` when the pool has no gate that accepts new posts). A root post
  is not `ready` while entries wait in the queue (a freed gate goes to the oldest one).
  `root.can_queue` — the root queue would take a new post now (`queue_len` below
  `queue_depth` and the estimated wait `queue_wait_s` within `max_wait_s`).
- `status`: `ok` when the database is up, both app relations are readable, hived answered
  and at least one pool has `reply.ready` or `root.can_queue`; `degraded` otherwise (the
  sections say why); `down` with HTTP 503 only when the database is unreachable.

A frontend's preflight (Denser: before opening the editor and again before submit) keys on
`status === 'ok'`, then on its pool: `reply.ready` for a reply; `root.ready` for a root post
that goes out at once, else `root.can_queue` (tell the user it will queue for about
`queue_wait_s` seconds). `GET /info` / `GET /api/lite-reply` stay static configuration.

Known gap: resource-credit exhaustion of a gate account is not detected; the gateway does
not track RC, so a pool can report ready and its broadcast still fail (`broadcast_failed`).

`lite-gateway-client health --gateway URL` prints the response and exits non-zero unless
`status` is `ok`.

## Through haf_api_node

Public path `/lite-gateway-api/…` (CORS `*`). Only the GETs may be cached by varnish; the
POSTs must not be (see `docs/haf_api_node.md`).
