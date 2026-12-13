# Decisions (2026-10-15)

Recorded here so the code's assumptions are traceable. The implementation plan's Phase 0.3
table in the HAF repo lists the remaining open ones.

## Repository and service shape

- **Standalone service** (`hive/lite_gateway`), Node 22 / TypeScript / Fastify, Postgres
  state. Denser's `/api/lite-reply` routes become a thin proxy to it, or the browser calls it
  directly; the body contract is kept.
- **`@hiveio/lite-account` lives here** and is published to the hive group npm registry.
  Denser consumes the published package; the vendored copy in Denser's `packages/lite-account`
  goes away with that change.
- **Public API by default.** Any Denser instance chooses its gateway; a private deployment
  for a proprietary frontend is just an unexposed instance. CORS `*`, no shared secret.
- **Integrated into haf_api_node** like the other APIs: compose include, Swagger labels,
  `/lite-gateway-api/` path, `/health` + `/sync-status`, haproxy healthcheck port.
- **State in a `lite_gateway` schema on the HAF server**, never a HAF context.

## Lite name grammar and uniqueness

- Keep `did:lite:<name>`.
- **Decision (implemented 2026-10-16): registrable names must be valid L1 names** (hived's
  `check_account_name`: 3–16 chars, dot-separated segments of ≥3, letter first, letter/digit
  last) **and must not be an existing L1 account** as of the registration block.
  - The lite_account app enforces both as a consensus rule (`register_account` → `rejected`
    receipt). The L1-existence check joins the context's fork-aware `accounts_view` with
    the framework's block-stamped authority rows, so the answer does not depend on the block
    range in flight (massive and live sync agree).
  - The gateway pre-checks the same (`names/{name}/availability`, `name_taken` on relay) so a
    user never burns a gate post on a doomed registration.
  - The adjective-noun-number generator yields ≤16 chars (short word lists + 3 digits).
- **Uniqueness over time is one-way only.** L1 does not know lite names, so an L1 account
  with the same name can be created _after_ the lite registration. Graduation therefore
  **may need a different name**: the flow tries the lite name first and otherwise asks the
  user for another; the `link` L2 op binds `did:lite:name → did:hive:whatever`, and the DID,
  not the name, is what attestations and history hang off.

## Edits and the gate binding

- A bridged comment can only be edited or deleted by the L1 account that posted it, so every
  post is bound to its gate account for life.
  - `posts(l1_author, permlink, did, attest_signer)` records the binding and, for information only, the key that attested it: edits and deletes check the lite account's posting authority, not that key.
  - Retiring an account from the pool (`gateways.accepts_new = false`) keeps its key and its
    edit/delete duty; `enabled = false` (key removed) makes its posts read-only.
  - A client that posted through gateway A cannot edit through gateway B
    (`wrong_gateway`). Discovery of "which service owns gate X" is an open item: the
    cheapest answer is an optional `endpoint` in `register_gate` that lite-aware frontends
    can read from `lite_posts.bridge_gates`.
- Edits re-post with a new attestation; `lite_posts` per-version attestation (plan §1.4)
  makes the new version current once attested. Edits and deletes are on by default;
  `LITE_GATEWAY_ENABLE_EDITS=false` stays as the operator kill switch.
- Deletes carry a signed `retract_post`, which `lite_posts` records as `retracted_block`.

## Deletes L1 refuses: tombstone via a trial broadcast (2026-10-17)

- hived refuses `delete_comment` for a comment with replies, with net-positive votes, or
  after payout. A lite user must still be able to remove such a post, so the gateway falls
  back to a **blank-edit tombstone**: ONE transaction re-posting the permlink with the
  canonical tombstone content (`tombstoneContent()`), the marker kept with `deleted: true`,
  the same `retract_post`, and the user's `tombstone_attest_tx` so the tombstone is their
  current attested version.
- **The refusal is detected by a trial broadcast, not a pre-check.** A refused transaction
  never reaches a block, so trying costs nothing (no RC, no interval slot on chain); a
  pre-check (reading replies, votes and payout state from hived or HAF) would race with
  replies and votes arriving between the check and the broadcast, and would still need the
  same fallback for the case it got wrong. The service matches hived's three assertion texts
  in the broadcast error; any other failure propagates as `broadcast_failed`. The gate's
  reply slot is claimed once for the whole operation and given back if both fail.
- The tombstone must keep the comment's parent (hived does not move comments), so the
  service records each post's parent in migration 0002 (`posts.parent_author` /
  `parent_permlink`) and validates `tombstone_attest_tx` against it. Posts relayed before
  that migration have no recorded parent and cannot be tombstoned; their refusal is surfaced.
- `posts.delete_mode` (`l1_delete` | `tombstone`) records which path a delete took.

## Root-post queue: re-sign at dequeue (2026-10-19)

- A root post whose gate slot is taken is queued per pool (FIFO) instead of refused; when a
  gate frees it is reserved for the head entry for a short sign window and the **client
  re-signs** its attestation for that gate (plan §0.3, §6 #5). The gateway never needs a
  long-validity attestation; it reuses the original one only if it already names the
  reserved gate and has more than 30 s left.
- The content cannot change between queueing and posting: a re-signed request must carry the
  same content hash. The permlink may change (it is minted at signing).
- Migration 0003 replaces the never-used 0001 `root_queue` table. Details in
  `docs/architecture.md`, "Root-post queue".

## Graduation and the treasury (2026-10-26)

Settled with the plan's D1–D5 (§6, §5.0a; Eric Frias, 2026-10-25/26):

- **An operator-named creator account** creates graduated accounts: from its claimed-account
  credit first, `account_create` at the median fee otherwise (since HF20 both give the same
  account). The gateway never runs `claim_account` itself.
- **One active key in the service: the creator's.** The operator makes the creator an active
  account-authority of each pool account, by hand, once; the same key then signs the treasury's
  active operations on the pool accounts. Pool accounts keep only their posting keys in the
  keys file. Found in the e2e run: hived no longer lets an active signature satisfy a posting
  authority, so the two posting operations involved are signed otherwise — the reward claim by
  the pool account's own posting key, `delegate_rc` by the creator's active key placed in the
  creator's posting authority (an operator step).
- **Unattended, approximate recovery of the spend**: a periodic pass claims the pool accounts'
  rewards, converts the HBD, powers down the VESTS and moves liquid HIVE to the creator toward
  a buffer of about 100 fees, and stops the pool accounts' power-downs at target. It never
  blocks a graduation; `/health.treasury.alert` and an operator top-up cover a shortfall.
  Graduation is off while the treasury is off.
- **Eligibility is a policy seam** (`service/src/graduation/policy.ts`), chosen by
  `LITE_GATEWAY_GRADUATION_POLICY`: `rewards` (this deployment's ledger total against a
  threshold, default one fee in HBD) or `allowlist`. A new policy is a new entry in
  `graduation/policies.ts`.
- Proposed defaults, not confirmed: the RC delegation (10 billion), the daily cap (20), one
  attempt per DID per hour, the 5 HIVE working balance, the `lite_graduation` marker in
  `json_metadata`.

## Relayed payloads are checked by the chain's resolver (2026-11-24)

Eric Frias, lite_gateway#31:

- Every lite-signed payload the gateway relays (`/reply`, `/post`, `/edit`, `/delete` with its
  tombstone attestation, `/l2`, `/graduate`) is checked against the lite account's authority
  **by calling l2_framework's `l2.resolve_authority`** with the recovered keys at
  lite_account's head block (`service/src/relay/authority.ts`), not by a TypeScript copy of
  the rule. The chain app is the validator; a stricter gateway refuses what the chain
  accepts, a looser one wastes broadcasts. Account members, thresholds and expiry therefore
  follow lite_account's resolver as it evolves.
- A post belongs to its lite account (`posts.did`), not to a key: `attest_signer` is kept as
  information only. Any shortfall is `auth_failed`, before anything is broadcast or counted.
- The resolver runs as its caller, so `db/install_app.sh` grants the service role what the
  resolver and lite_account's resolver read; a change to what they read needs a grant here.
- A first post's `register_tx` is still validated by the package alone (nothing is indexed
  yet); a later post of an account this gateway registered but lite_account has not indexed
  answers `relay_unavailable` + `retry_after_s` rather than going out unchecked.

## A new post only creates its permlink; a signed transaction is relayed once (2026-12-08)

Eric Frias, lite_gateway#34 (the overwrite and the replay fixed together, one relay path):

- hived applies a `comment_operation` on an existing (author, permlink) with the same parent
  as an edit, so `/reply`, `/post` and a dequeued root post refuse (`permlink_taken`) any
  permlink of the gate this gateway booked (live, of any lite account, or deleted) and any
  comment of the gate on chain. The chain is read from `lite_posts.bridge_posts` first and
  from HAF's account operations otherwise (lite_gateway#43: hived removed
  `database_api.find_comments` in 1.28.6): lite_posts indexes only gate comments
  carrying a bridge marker, so it can prove a permlink taken but never free. Edits go through
  `/edit` only.
- HAF has no index on a comment's permlink (hive_fork_manager indexes `hafd.operations` by
  block and type only), so reading the gate's comment operations from HAF alone fetched the
  body of every one the gate ever made, each new post (lite_gateway#45). The gateway keeps
  its own copy instead, in its schema (not a HAF context): `lite_gateway.gate_comments`
  holds the (author, permlink) of the gate's comments in irreversible blocks, and
  `gate_comment_scans` the gate's `account_op_seq_no` they are copied up to. The check reads
  from HAF only the gate's comment operations past that number (index range on
  `hafd.account_operations (account_id, account_op_seq_no)`, one body per operation) and
  copies the irreversible ones as it goes; reversible ones are answered but never copied,
  since a fork can drop them and reuse their numbers. The first check of a gate after
  install reads its whole history once; afterwards the cost is the operations since the
  previous check. Measured on the stand-in database with a 50k-comment gate: 1.5 ms for a
  free permlink, no operation body read (`EXPLAIN` in `db.integration.test.ts`), where the
  read through the gate's history fetched all 50k bodies. Widening `lite_posts.bridge_posts`
  to every gate comment was left out: it is another app's index and still lags head.
- This replaces "replays are not the gateway's business" (`/l2`): every lite-signed
  transaction a relay route broadcasts (attestations, retractions, tombstone attestations,
  `/l2` transactions, the graduation link) is keyed by its L2 digest in
  `lite_gateway.relayed_digests`; a repeat answers `replayed` (409) before anything is counted
  or broadcast. The digest is recorded in the database transaction that charges the relay
  (quota, `/l2` window) and released on every path that gives the charge back (failed
  broadcast, busy gate, queue entry cancelled or expired), so an honest retry of a failed
  relay is not a replay. Rows live until the transaction's `expiration`. `nonce` is not a
  replay protection; the unsigned `register_tx` is not keyed. A new relay route must record
  and release its digests the same way.
- A new post's checks run in this order: gate and validation, authority, permlink, replay
  store, CAPTCHA, ban and registration (the identity row is the first write), quota with the
  digest, gate slot, broadcast.

## The owner-signed link carries the graduated account's keys; one creation per DID (2026-12-08)

Eric Frias, lite_gateway#35 with lite_account#18 (the chain app is the authority; the gateway
produces the shape it accepts):

- `link { name, account, keys: { owner, active, posting, memo } }` is signed by the lite
  account's **owner** authority, on `/graduate` and on `/l2` alike (`relay/authority.ts`). A
  device's posting key no longer decides the keys of the account the lite name moves to.
- `POST /graduate` is `{ tx, client_id? }` only: the account is created with the keys of the
  signed link and the 202 repeats them; a client reads the account back before reporting
  success. Keys beside the link are refused, not ignored.
- One creation per DID: a `lite_gateway.graduations` row whose creation went out
  (`create_trx_id`, not failed) makes the next `POST /graduate` `not_eligible`, naming the
  account (`account` in the error body) so the client relays the link through `/l2`. A refused
  creation does not count. Proposed, not confirmed: refusing rather than relaying the link
  alone.

## Still open

- Tiered pools: modelled as several pools; promotion rules not written.
- CAPTCHA provider for the public deployment (Turnstile implemented; hCaptcha would be a
  second `CaptchaVerifier`).
- Payout options / beneficiaries on root posts (gateway policy; not set yet).
