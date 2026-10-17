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
   slot, or answers `pool_busy` (503, `retry_after_s`) for a root slot.

Nothing in the request chooses "a gateway": the request _is_ bound to one account, and that
binding is permanent for edits and deletes.

## Endpoints

| Method | Path                               | Purpose                                                                            |
| ------ | ---------------------------------- | ---------------------------------------------------------------------------------- |
| GET    | `/` , `/openapi.json`              | OpenAPI document                                                                   |
| GET    | `/info` (alias `/api/lite-reply`)  | chain id, app namespace, pools, CAPTCHA policy, limits, `gate_account`             |
| GET    | `/gates`                           | pool accounts and slot state                                                       |
| GET    | `/gates/next?kind=&pool=`          | account to sign for next                                                           |
| GET    | `/names/{name}/availability`       | lite + L1 grammar, lite registry, L1 accounts                                      |
| POST   | `/reply` (alias `/api/lite-reply`) | relay a reply                                                                      |
| POST   | `/post`                            | relay a root post (`parent_author` '', `parent_permlink` = community or first tag) |
| POST   | `/edit`                            | re-post with new content + new attestation, same account and permlink              |
| POST   | `/delete`                          | `delete_comment` + `retract_post`; tombstone blank-edit when L1 refuses the delete |
| GET    | `/health`                          | process / database / app schemas                                                   |
| GET    | `/sync-status`                     | `{ last_block_num, last_block_time }` of the `lite_posts` context                  |

Request and response bodies for `/reply` are byte-compatible with the Denser v0 relay
(`LiteReplyRequest` / `LiteReplyResponse` in `@hiveio/lite-account`); `captcha_token` is the
one new optional field.

## Error codes

v0 codes: `invalid_request`, `content_mismatch`, `bad_signature`, `rate_limited`,
`permlink_taken`, `broadcast_failed`, `relay_unavailable`.

New: `pool_busy` (503 + `retry_after_s`), `quota_exceeded` (429), `banned` (403),
`wrong_gateway` (409), `not_owner` (403), `not_found` (404), `name_taken` (409),
`captcha_required` / `captcha_failed` (400), `edits_disabled` (501).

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

## Through haf_api_node

Public path `/lite-gateway-api/…` (CORS `*`). Only the GETs may be cached by varnish; the
POSTs must not be (see `docs/haf_api_node.md`).
