# @hiveio/lite-account

Protocol primitives for Hive lite accounts (L2-native accounts, hive/haf#214), shared by
the gateway service and by frontends such as Denser:

- `jcs` / `digest`: RFC 8785 canonicalization and the L2 signing digest `sha256(chain_id || JCS(value))`,
  byte-identical to HAF's `hive.l2_transaction_digest`.
- `keys` / `sign`: Hive-format secp256k1 keys and canonical recoverable signatures.
- `ops`: builders for the L2 operations of the `lite_account` and `lite_posts` apps.
  `registerGateOp(account, gatewayUrl?)` carries the gateway's public base URL as `gateway_url`
  (lite_posts shows it on the gate's profile); without a URL the op is `{ account }` alone.
- `names` / `permlink`: name grammars (lite and L1) and permlink minting: a reply gets
  `re-<parent-author>-<parent-permlink>-<hash6><rand4>`, a root post `<title-slug>-<hash6><rand4>`
  (just `<hash6><rand4>` when the title has nothing to slug).
- `reply-flow` / `relay` / `relay-validate`: what the browser builds (replies, posts, edits, deletes),
  what it sends to a gateway, and the gateway's pure validation of it. A root post goes through
  `postLiteRootPost`, which resolves with a queue ticket when the gate's root slot is taken;
  `waitForLiteQueue` then follows the ticket and calls back to re-sign the same content for the
  gate the gateway reserved (`getLiteQueueEntry` / `postLiteQueued` / `cancelLiteQueued` are the
  single calls).
- `social` / `relayL2`: lite_social operations a lite account signs (`buildSocialOp`, signed with
  `signL2Operations`) and their relay through a gateway's `POST /l2`.
- `authority` / `readAuthority`: a lite account's authority as a gateway serves it
  (`GET /names/{name}/authority`) and the `update_authority` edits built from that answer:
  `enrollRoot` (owner = passkey root key + optional backup), `addDevice`, `renewDevice` and
  `removeDevice` (a device's posting key with `expires` / `meta`; removal is the sign-out shape
  the device key may sign alone). The builders restate only members that are exactly a
  `secp256k1` key member (`type`, string `value`, no `account`) or exactly an account member
  (string `account`, no `type` / `value`), each with a positive integer `weight`; any other
  member throws, naming the role and member index, and nothing is built.
- `graduation`: `linkOp(name, account, keys)` (the lite_account `link` that carries the new L1
  account's public keys; sign it with the lite account's owner key), `readGraduation` and
  `graduate(gatewayUrl, { tx })`. The gateway creates the account with the keys of the signed
  link and answers with them: compare them and read the account back
  (`database_api.find_accounts`) before reporting success.
- `tombstone`: the canonical content a gateway blank-edits a deleted comment to when L1 refuses
  `delete_comment`.

## Retries and replays

A gateway relays each signed L2 transaction once: sending the same transaction (byte-identical
signed fields, so the same digest) again answers `replayed` (409), on every relay route,
until the transaction's `expiration`. The optional `nonce` of an L2 transaction is **not** a
replay protection; it only makes two otherwise identical transactions differ. A client that
re-signs on retry (a new `expiration` or `nonce`) is unaffected. A client that re-sends the
same transaction after a network error can read `replayed` as "already relayed": the first
attempt went out. A relay that did not go out (a failed broadcast, a busy gate) does not
count, so the same transaction may be sent again after such an error.

A new post's permlink must be free on the gate: a permlink the gate already used, by any lite
account or none, answers `permlink_taken`; change an existing post with an edit
(`buildLiteEditRequest`), not with a new post on its permlink.

## Release notes

- 0.3.1: the authority builders refuse a malformed member of the read authority (an account
  member carrying `type` / `value`, a non-string `account`, a non-`secp256k1` or value-less key
  member, a non-positive or fractional `weight`) instead of restating it as an account member.
- 0.3.0 (breaking): `linkOp(name, account, keys)` puts the new account's keys inside the signed
  `link`, which the owner key signs; `LiteGraduateRequest` is `{ tx }` (no `keys` /
  `memo_key`); `GraduationKeys.memo` is required; `LiteGraduated` carries `keys`.

Published to the hive group npm registry on GitLab; frontends depend on it instead of vendoring it.
