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
  the device key may sign alone).
- `tombstone`: the canonical content a gateway blank-edits a deleted comment to when L1 refuses
  `delete_comment`.

Published to the hive group npm registry on GitLab; frontends depend on it instead of vendoring it.
