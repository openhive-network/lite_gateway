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
| GET    | `/names/{name}/graduation`         | may the lite account graduate here: policy, rewards, threshold, linked account      |
| POST   | `/graduate`                        | create the L1 account a lite account graduates to, delegate RC, relay its `link`    |
| GET    | `/queue/{id}`                      | state of a queued root post                                                         |
| POST   | `/queue/{id}/post`                 | post a `ready` queued root post (re-signed request, or `{}`)                        |
| DELETE | `/queue/{id}`                      | cancel a queued root post                                                           |
| GET    | `/health`                          | database, app schemas, hived, per-pool posting readiness, graduation, treasury      |
| GET    | `/sync-status`                     | `{ last_block_num, last_block_time }` of the `lite_posts` context                   |

Request and response bodies for `/reply` are byte-compatible with the Denser v0 relay
(`LiteReplyRequest` / `LiteReplyResponse` in `@hiveio/lite-account`); `captcha_token` is the
one new optional field.

## Error codes

v0 codes: `invalid_request`, `content_mismatch`, `bad_signature`, `rate_limited`,
`permlink_taken`, `broadcast_failed`, `relay_unavailable` (also, with `retry_after_s`, a post by
an account registered moments ago that `lite_account` has not indexed yet).

`replayed` (409) on every route that relays a lite-signed payload: the transaction was
relayed before (see "Permlinks and replays" below). A client that sends the same transaction
again after a network error can read it as "already relayed"; one that re-signs on retry never
sees it.

`auth_failed` (403) on every route that relays a lite-signed payload (`/reply`, `/post`,
`/queue/{id}/post`, `/edit`, `/delete`, `/l2`, `/graduate`): the signatures do not satisfy
the lite account's authority (see "Authority" below).

New: `pool_busy` (503 + `retry_after_s`), `quota_exceeded` (429), `banned` (403),
`wrong_gateway` (409), `not_owner` (403), `not_found` (404; also an unknown name's authority), `name_taken` (409),
`captcha_required` / `captcha_failed` (400), `edits_disabled` (501), `queue_not_ready` (409),
`queue_resign_required` (409), `queue_expired` (410). `queued` (202) is not an error.

`POST /l2` only: `too_large` (413), `app_not_relayed` (403), `method_not_relayed` (403),
`mixed_actors` (400), `wrong_signer` (400); its per-DID `rate_limited`
(429) carries `retry_after_s`.

`POST /graduate` only: `not_eligible` (403; with `account` when the DID already got an account
here), `name_invalid` (400), `name_taken` (409),
`graduation_disabled` (503), `daily_cap` (429 + `retry_after_s`), `creator_balance` (503); one
attempt per DID per hour (`rate_limited`, 429 + `retry_after_s`). It also answers the
`POST /l2` codes of its `tx`.

## Relaying L2 transactions (`POST /l2`)

Body: `{ "tx": <signed L2 transaction>, "client_id"?: "…" }`, the transaction as the L2
framework defines it (`app`, `version`, `operations[]`, `expiration`, `nonce?`,
`signatures[]`). `@hiveio/lite-account` builds it: `buildSocialOp(method, args)`,
`signL2Operations(ops, postingWif, app, expiration, chainId)`, then `relayL2(gateway, tx)`.

Checked in this order, all before anything is broadcast or counted (a transaction relayed
before is `replayed` after step 4, before the ban and the windows; it counts against neither):

1. at most 16 KiB of JSON and 10 operations (`too_large`);
2. `tx.app` is in the allow-list (`app_not_relayed`) and every method is listed for it
   (`method_not_relayed`). `GET /info` → `limits.l2.apps`. Default
   (`LITE_GATEWAY_L2_APPS` unset): `lite_social` with its lite-signed methods, under the
   deployment's namespace (posts app `lite_posts_test` → `lite_social_test`), and
   `update_authority` and `link` under the deployment's account app id (`LITE_GATEWAY_ACCOUNT_APP`);
3. every operation's actor is the same `did:lite:<name>`: `args.actor`, or for
   `update_authority` (args `{ name, role, authority }`) and `link` (args `{ name, account, keys }`)
   `did:lite:<args.name>`
   (`wrong_signer` for a `did:hive` actor, `mixed_actors`, `invalid_request` for anything else,
   including an `update_authority` without `args.role`); `expiration` within
   `max_expiration_minutes` (`invalid_request`);
4. the signatures, recovered over the L2 digest of the transaction as received, satisfy, for
   every operation, one of the authorities allowed to sign it (see "Authority" below;
   `auth_failed`). A social operation needs the **posting** authority, a `link` the **owner**
   authority (it names the keys of the L1 account the lite name moves to). An `update_authority`
   needs the edited role's editors (`lite_account.editor_roles_for`): **owner** for `owner`
   and `posting`, the declared editor roles for an app-defined role (`invalid_request` for a
   role lite_account does not know); for `posting` the **posting** authority is accepted too.
   The gateway does not interpret the member set: lite_account applies a posting-signed
   posting edit only when it is the signers removing themselves and records any other as an
   `auth_failed` receipt. An account registered moments ago and not indexed yet has no
   authority, so it is refused;
5. a ban (`banned`), the client brake (`LITE_GATEWAY_RATE_LIMIT_IP` / `_CLIENT`, shared with the
   other relay routes; the IP is the left-most `X-Forwarded-For` entry, see README, "Client
   address") and the per-DID limit: `LITE_GATEWAY_AUTHORITY_RATE` (default 10 per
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
and the per-DID windows (`budget` = `l2` or `authority`), and its digest in the replay store
in the same database transaction: the same signed transaction sent again is `replayed`
(see "Permlinks and replays").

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

## Permlinks and replays

**A new post takes only a free permlink.** hived applies a `comment_operation` on an existing
(author, permlink) with the same parent as an edit, whoever's attestation travels with it. So
`/reply`, `/post` and a dequeued root post answer `permlink_taken` (409) for a permlink of the
gate that this gateway booked (a live post of the same lite account: use `/edit`; another
account's; or a deleted one, whoever attests it) and for any comment of the gate on chain the
gateway never booked. The chain is read from `lite_posts.bridge_posts` first (a row answers
and otherwise from HAF (the gate's `comment_operation`s in `hive.account_operations_view`;
the irreversible ones are copied into `lite_gateway.gate_comments`, so a check reads from HAF
only the gate's operations since the previous check):
lite_posts indexes only the gate comments carrying a bridge marker, so only HAF can say a
permlink is free. HAF misses a comment broadcast to hived but not yet in a block it synced
(this gateway's own in-flight posts are booked); a comment deleted on chain still counts as
taken. When HAF cannot answer, the post is refused `relay_unavailable` (503). A queued root post's permlink is checked again when it is posted.

**A signed transaction is relayed once.** The replay store
(`lite_gateway.relayed_digests (digest, app, expiration, relayed_at)`) keys every relayed
lite-signed transaction by its L2 digest (what its signatures cover): the attestation of a new
post or an edit, a delete's `retract_tx` and `tombstone_attest_tx`, a `POST /l2` transaction
and a graduation's link. A transaction whose digest is there answers `replayed` (409) before
anything is counted or broadcast, until its `expiration`, when the row is purged (an expired
transaction is refused anyway). The digest is recorded in the same database transaction that
charges the request (a new post's quota, an `/l2` window) and given back when the relay does
not go out (a failed broadcast, a busy gate, a queued post cancelled or expired), so the same
transaction can be sent again. `nonce` is no replay protection: it only makes two otherwise
identical transactions differ. The unsigned `register_tx` is not keyed; its attestation is.

**Order of the checks of a new post:** gate and validation, authority, permlink, replay store,
CAPTCHA (a first post), ban and registration policy (the identity row is written here, not
earlier), daily quota with the digest, gate slot, broadcast. An edit or delete checks the
replay store right after the authority, before the post's ownership: a delete that went out
ended it, and its replay answers `replayed`.

## Authority

Every lite-signed payload the gateway relays is checked, before anything is broadcast or
counted, against the lite account's authority the way the chain apps check it: the gateway
calls l2_framework's `l2.resolve_authority(did, role, signer_keys, block)` with the recovered
keys, at `lite_account`'s head block. The signing key members' weights must reach the
role's threshold; a key member whose `expires` is at or before that block's time does not
count; an account member (another lite account, or an L1 account) counts with its weight
when its own authority of the **same role** is satisfied, at most 4 levels deep. Any
shortfall is `auth_failed`.

- `/reply`, `/post` (and a queued post when it is posted): the `attest_post` signer must
  satisfy the attester's **posting** authority. A first post carrying `register_tx` is
  checked against the posting authority it registers (the registering key signs both).
- `/edit`, `/delete`: see "Edits and deletes".
- `/l2`, `/graduate`: the operation's role rules (see "Relaying L2 transactions").

## Edits and deletes

- The request names the post by `l1_author` + `permlink`; the service must hold that
  account's key and must have relayed that post for the same lite account (`not_owner`).
- A post belongs to the lite account, not to a key: the edit's `attest_tx`, the delete's
  `retract_tx` and its `tombstone_attest_tx` must each satisfy the lite account's
  **posting** authority (see "Authority" below), by any of its keys: a device added or rotated
  in after the post was made can edit and delete it, and the retraction and the tombstone
  attestation may be signed by different keys. The authority is checked first: a key outside
  the requesting account's authority is `auth_failed` whoever owns the post.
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

## Graduation (`GET /names/{name}/graduation`, `POST /graduate`)

A lite account that earned enough through this gateway graduates to an L1 account: the
operator's creator account (`LITE_GATEWAY_CREATOR_ACCOUNT`) creates it with keys the user's
signer produced, and the lite account's `link` (lite_account) records which account it became.

`GET /info` → `features.graduate_v2: true` says this gateway's `POST /graduate` takes the
owner-signed `link` carrying the new keys in `args.keys`, sent as `{ tx }`, and repeats `keys` in
its `202`. It describes the request shape only and is `true` whether or not graduation is
enabled here: availability is `graduation_disabled` and `GET /names/{name}/graduation`.

`GET /names/{name}/graduation` (404 `not_found` for an unknown lite name):

```json
{
  "ok": true,
  "name": "alice",
  "eligible": false,
  "reason": "below_threshold",
  "policy": "rewards",
  "rewards_hbd": 1.25,
  "threshold_hbd": 3.0,
  "linked_account": null
}
```

- `policy` is `LITE_GATEWAY_GRADUATION_POLICY`. `rewards`: eligible once `rewards_hbd` — the
  account's author payouts in `lite_posts.reward_totals` summed over this deployment's pool
  accounts (every pool) — reaches `threshold_hbd` (`LITE_GATEWAY_GRADUATION_THRESHOLD_HBD`, by
  default the chain's median `account_creation_fee` in HBD at the median price feed, read at
  each check); reasons `rewards_reached` / `below_threshold`. `allowlist`: eligible when the name
  is on `LITE_GATEWAY_GRADUATION_ALLOWLIST`; reasons `allowlisted` / `not_allowlisted`,
  `threshold_hbd` null.
- `linked_account` is `lite_account.linked_account(name)`; a linked account is not eligible
  (`already_linked`).

`POST /graduate`:

```json
{
  "tx": {
    "app": "lite_account",
    "version": 1,
    "operations": [
      {
        "method": "link",
        "args": {
          "name": "alice",
          "account": "alice",
          "keys": { "owner": "STM…", "active": "STM…", "posting": "STM…", "memo": "STM…" }
        }
      }
    ],
    "expiration": "…",
    "signatures": ["…"]
  }
}
```

`tx` is the lite account's `link` (`linkOp(name, account, keys)`), signed by its **owner**
authority, under this gateway's account app id. `args.keys` are the new account's four public
keys in the chain's format (`invalid_request` when one is missing, not a key of this chain, or
another field is there); the account is created with exactly these keys, each a single-key
authority (memo: the memo key), so the signature covers them. Nothing else in the body
describes the account: a body with fields beside `tx` and `client_id` (the former `keys` /
`memo_key`) is `invalid_request`. In this order, and with nothing broadcast before the last
check passed:

1. `graduation_disabled` unless `LITE_GATEWAY_GRADUATION_ENABLED`, a creator key and the
   treasury (`LITE_GATEWAY_TREASURY_INTERVAL_S` > 0) are all configured.
2. `tx` passes every `POST /l2` check with `link` as the only method (the owner authority of
   `args.name` signed it; `auth_failed` otherwise, also for a posting-signed link).
3. `not_eligible` when the account is linked already, when this gateway already created an
   account for the DID (`account` names it; the link did not apply yet: relay it through
   `POST /l2`), or when the policy says no. One creation per DID: a creation hived refused
   does not count, and the DID may try again after its hour.
4. `name_invalid` for a name hived would refuse; `name_taken` for an existing L1 account, or
   for another lite account's name (kept for that account's own graduation).
5. One attempt per DID per hour (`rate_limited`) and at most `LITE_GATEWAY_GRADUATION_DAILY_CAP`
   creations per 24 h (`daily_cap`). An attempt refused by the checks above does not count; a
   creation hived refused counts against the hour, not the cap.
6. The creator account's `pending_claimed_accounts`: positive → `create_claimed_account`
   (`path: "claimed"`); else `account_create` at exactly the median fee (`path: "paid"`), or
   `creator_balance` when its liquid HIVE is below one fee. Both are signed by the creator's
   active key; `json_metadata` is `{ "lite_graduation": { "did": "did:lite:<name>" } }`. Since
   HF20 both give the same account (the fee goes to `null`, no initial VESTS).
7. `delegate_rc` of `LITE_GATEWAY_GRADUATION_RC_DELEGATION` from the creator to the new account
   (a posting operation: the creator's posting authority must hold its active key).
8. The `link` goes out exactly as `POST /l2` relays it: one `custom_json` through a gate of the
   default pool.

```json
{
  "ok": true,
  "account": "alice",
  "create_trx_id": "…",
  "link_trx_id": "…",
  "path": "claimed",
  "keys": { "owner": "STM…", "active": "STM…", "posting": "STM…", "memo": "STM…" }
}
```

`202`. `keys` repeats the keys the account was created with: a client compares them with the
ones it signed and reads the account back (`database_api.find_accounts`) before reporting
success. A failed creation answers `broadcast_failed` and broadcasts nothing else. Once the
account exists the answer is `202` whatever follows: a failed RC delegation is logged, and a
failed link answers `link_trx_id: null` — the client relays the same `tx` through `POST /l2`
(which relays `link` for that purpose). Every creation is logged at WARN with the account, path
and fee, and counted in `/health.graduation.created`. `@hiveio/lite-account`: `linkOp`,
`readGraduation(gatewayUrl, name)`, `graduate(gatewayUrl, { tx })`.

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
  },
  "graduation": { "enabled": true, "created": { "claimed": 2, "paid": 1 } },
  "treasury": {
    "enabled": true,
    "buffer_fees": 87.4,
    "target_fees": 100,
    "low_water": 20,
    "hive_in_flight": 31.2,
    "hbd_converting": 4.5,
    "vests_withdrawing": 41820.5,
    "last_pass_at": "2026-10-26T12:00:00.000Z",
    "alert": false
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
- `graduation`: whether `POST /graduate` creates accounts, and the accounts this process
  created per path.
- `treasury`: the pass that keeps the creator funded (README, "Graduation"), as of its last run
  (amounts null before the first). `buffer_fees` is the creator's liquid HIVE in median account
  creation fees; `hive_in_flight` the HIVE expected from the pool accounts' HBD conversions
  (`hbd_converting`) and power-downs (`vests_withdrawing`); `alert` is true below `low_water`.
  `enabled` is false without a creator key or with `LITE_GATEWAY_TREASURY_INTERVAL_S=0`. The
  treasury does not affect `status`.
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
