# lite_gateway

The gateway service for Hive **lite accounts** (L2-native accounts with Hive-grade authority,
no hardfork; hive/haf#214). A lite account cannot sign L1 transactions, so a _gateway_ posts
on its behalf: it relays the user's comment as a "bridged" `comment_operation` from one of
its own L1 accounts, together with the user's signed L2 attestation, and pays the resource
credits. The `lite_posts` HAF app indexes the attestation and a lite-aware hivemind renders
the comment under the lite identity.

This repository holds:

| Path                     | What                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `service/`               | the gateway HTTP service (Node 24 / TypeScript / Fastify / PostgreSQL)                                |
| `packages/lite-account/` | `@hiveio/lite-account`: the protocol package frontends and the service share (moved here from Denser) |
| `db/`                    | the service's PostgreSQL schema (`lite_gateway`, not a HAF context) and installer                     |
| `haf_api_node/`          | compose include + notes for running it in the haf_api_node stack                                      |
| `docs/`                  | architecture, API contract, decisions                                                                 |

Design and plan live in the HAF repo: `docs/investigations/2026-10-09-lite-accounts-full-posting-experience.md`
and `2026-10-15-lite-accounts-implementation-plan.md` (this service is its Phase 1).

## What the service does

- **Relays** replies (`POST /reply`) and root posts (`POST /post`): validates the L2
  transactions (attestation signed by the lite posting key over the exact content, unsigned
  `register_account` on the first post), checks every lite signature against the lite
  account's authority as the chain apps will (`l2.resolve_authority`: weights, expiry,
  account members; `auth_failed` otherwise, nothing broadcast), takes only a free permlink
  (`permlink_taken` for any comment of the gate, booked here or on chain: hived would apply it
  as an edit), relays each signed transaction once (`replayed` for a repeat, on every relay
  route; `docs/api.md`, "Permlinks and replays"), applies per-identity daily quotas and the gate
  account's hived posting intervals, broadcasts one L1 transaction signed with the gate's
  posting key, records the post.
- **Pools** several gate accounts and tells clients which one to sign for (`GET /gates/next`).
  hived allows one root post per author per 5 minutes and one reply per 3 seconds, so
  throughput scales with the pool.
- **Queues root posts** when the signed gate's 5-minute root slot is taken (see "Root post
  queue" below).
- **Edits and deletes** (`POST /edit`, `POST /delete`) go to the account that posted the
  original: L1 identifies a comment by (author, permlink), so a post is bound to its gate
  account for life, and to its lite account rather than to a key: any keys satisfying the
  account's posting authority may edit or delete it. An edit is a new version the lite
  account attests. When hived refuses `delete_comment` (replies, net-positive votes, after
  payout) the delete falls back to a blank-edit **tombstone** (`[deleted]`, attested by the
  lite account when the client sends `tombstone_attest_tx`); the response's `mode` says which
  happened. On by default; `LITE_GATEWAY_ENABLE_EDITS=false` turns both off.
- **Registration policy**: optional CAPTCHA, and a lite name must be free in both the lite
  registry and L1 accounts (`GET /names/{name}/availability`), so it can be carried over at
  graduation.
- **Graduates** lite accounts to L1 accounts (`GET /names/{name}/graduation`,
  `POST /graduate`) and keeps the account that creates them funded from the pool accounts'
  rewards (see "Graduation" below). Off by default. `GET /info` answers
  `features.graduate_v2: true` on every build with the owner-signed `POST /graduate`, enabled or
  not (availability: `GET /names/{name}/graduation`).
- **Self-registers** each pool account as a gate (`register_gate`) on start, publishing this
  gateway's public URL with it (see "Public URL" below).
- Serves its **OpenAPI** document at `/` for the haf_api_node Swagger UI, plus `/health` and
  the uniform `/sync-status`.

Keys: the pool accounts' **posting** keys, from a JSON file (`keys.example.json`), and, for
graduation only, ONE **active** key: the creator account's (`LITE_GATEWAY_CREATOR_ACTIVE_WIF`).

## Run it

```bash
pnpm install
pnpm -r build                      # package dist + service bundle
cp keys.example.json keys.json     # fill in real posting keys; never commit it
export LITE_GATEWAY_DB_URL=postgresql://lite_gateway_owner@haf-host/haf_block_log
export LITE_GATEWAY_KEYS_FILE=./keys.json
export LITE_GATEWAY_ACCOUNT_APP=lite_account_test LITE_GATEWAY_POSTS_APP=lite_posts_test   # test namespace
db/install_app.sh --host=haf-host  # as haf_admin: schema + role + grants (idempotent)
pnpm --filter @hiveio/lite-gateway start
```

`pnpm --filter @hiveio/lite-gateway dev` runs from source with reload. The full variable
list is in `.env.example` and `service/src/config.ts`.

### Public URL

`LITE_GATEWAY_PUBLIC_URL` is this gateway's public base URL, e.g.
`https://api.hive.blog/lite-gateway-api`. In a deployment it must be an absolute `http://` or
`https://` URL; the default `/lite-gateway-api` only suits a local run. It is the OpenAPI
server URL, `public_url` in `GET /info`, and the `gateway_url` every pool account publishes in
its `register_gate`: lite accounts are global, but only the gateway holding a post's L1 author
key can edit or delete it, so a frontend reads the author's gateway from its lite_posts
profile (`lite.get_profile(<gate>).lite.gateway_url`). `GET /info` also lists every pool
account in `gate_accounts`.

At startup the gateway compares, per pool account, the URL lite_posts indexed with the
configured one. An unregistered account broadcasts `register_gate` with the URL; a registered
one whose indexed URL differs (none yet, or the setting changed) broadcasts it once more
(logged as `url_updated`; lite_posts updates the URL only, `registered_block` stays). The
decision is taken once per start: a broadcast not indexed yet is repeated at the next restart
only. A relative URL is never published: registration goes out without it, nothing is
re-broadcast, and the gateway warns once. A lite_posts without the `gateway_url` column (older
than lite_posts#22) is treated the same way, with a warning naming the upgrade.

### Client address

Fastify runs with `trustProxy: true` (`service/src/app.ts`), so `request.ip` is the
**left-most** `X-Forwarded-For` entry. It keys the per-IP relay brake
(`LITE_GATEWAY_RATE_LIMIT_IP` within `LITE_GATEWAY_RATE_LIMIT_WINDOW_S`) and is the CAPTCHA's
`remoteip`. The gateway keeps no trusted-proxy list on purpose: the edge owns that knowledge.
Behind an edge that passes a caller's header through, a caller chooses its own address
(`X-Forwarded-For: 203.0.113.9` lands left of the real one) and escapes the brake.

The edge must therefore hand the gateway a normalised header: the client address as the edge
determined it, with forwarding headers from untrusted callers discarded.

- haf_api_node's Caddy does this: `header_up X-Forwarded-For {client_ip}`, where `{client_ip}`
  is resolved right to left over `CADDY_TRUSTED_PROXIES` (haf_api_node#166).
- An nginx front does it with a `geo` of trusted peer ranges and a `map` that keeps the chain
  for them and replaces it with the peer address for everyone else (`geo`/`map` in `http`,
  `proxy_set_header` in the gateway's `location`):

  ```nginx
  geo $xff_trusted {
      default          0;
      198.51.100.0/24  1;   # trusted relays' egress ranges
  }
  map $xff_trusted $lite_xff { 1 $proxy_add_x_forwarded_for; default $remote_addr; }
  proxy_set_header X-Forwarded-For $lite_xff;
  ```

- Any other edge (a bare nginx, an ALB, Cloudflare in front of Caddy) needs the equivalent.

A relay that legitimately forwards a browser's address, e.g. a Denser instance on another host
calling this gateway, must be a trusted peer at the edge: its egress address in
`CADDY_TRUSTED_PROXIES`, or in the nginx `geo`. Otherwise all of its users share the relay's own
address and one brake bucket. A trusted relay must itself send a normalised header, since its
left-most entry is taken as is. A CDN in the trusted list (Cloudflare) **appends** to the
caller's header rather than replacing it, so trusting the CDN is not enough: the edge must
rewrite the header (`{client_ip}`, `$remote_addr`), not merely pass the CDN's on.

### Dependency versions

`@hiveio/wax`, `typescript` and `tsx` come from hive/common-ci-configuration's pnpm catalogs
(`catalog:hiveio-toolset`, `catalog:typescript-toolset`), never from a version in a
`package.json`. The `npm-common-config` submodule tracks ccc's `develop`; its catalogs live in
the marked region of `pnpm-workspace.yaml`. To take a ccc catalog bump:

```bash
git submodule update --init --remote npm-common-config
python3 npm-common-config/scripts/python/pnpm-catalog-sync.py   # rewrites the marked region
pnpm install                                                     # refreshes pnpm-lock.yaml
```

and commit the submodule, `pnpm-workspace.yaml` and `pnpm-lock.yaml` together. CI merges the
catalogs before every install, so a pipeline already builds against a newer ccc catalog
(keeping the refreshed lockfile as the `pnpm-lock.catalog-refreshed.yaml` artifact), and
`pnpm_catalog_check` reports the commit that is still due.

### Smoke-test a deployment

The bundle also ships a small client (`service/dist/cli/client.mjs`, `node /app/dist/cli/client.mjs`
in the image) that does exactly what a browser does with `@hiveio/lite-account`: it keeps a
device identity in a JSON file, builds the signed request and posts it.

```bash
C="node service/dist/cli/client.mjs"
$C info          --gateway https://api.example/lite-gateway-api
$C availability  --gateway $GW --name carol
$C reply         --gateway $GW --identity carol.json --name carol --parent someone/some-post --body "hi"
$C post          --gateway $GW --identity carol.json --name carol --category test --title "t" --body "b"
```

The identity file is created on first use (mode 0600) and marked registered after the first
accepted post. Output is one JSON document; a refused relay call prints the gateway's error
body and exits 1.

### Root post queue

A root post whose gate account posted a root less than 5 minutes ago is not refused: the
gateway queues it per pool (FIFO, at most `LITE_GATEWAY_ROOT_QUEUE_DEPTH` entries, waits up to
`LITE_GATEWAY_ROOT_QUEUE_MAX_WAIT_S`) and answers 202 with a `queue_id`. When a gate frees it is
reserved for the oldest entry for `LITE_GATEWAY_QUEUE_SIGN_WINDOW_S`; the client re-signs its
attestation for that gate (the content cannot change) and posts it through
`POST /queue/{id}/post`. An unused reservation expires and passes the gate on; cancelled and
expired posts get their quota back. `LITE_GATEWAY_ROOT_QUEUE_DEPTH=0` turns the queue off
(`pool_busy` as before). Browsers use `postLiteRootPost` + `waitForLiteQueue` from
`@hiveio/lite-account`; the CLI does the same:

```bash
$C post         --gateway $GW --identity carol.json --name carol --category test --title "t" --body "b"
                # queued: prints the ticket on stderr, waits, re-signs, prints the result
$C post         ... --no-wait          # print the ticket and exit
$C queue-status --gateway $GW --id QUEUE_ID
$C queue-cancel --gateway $GW --id QUEUE_ID
```

### Graduation

A lite account whose author payouts through this deployment's pool accounts reach a threshold
(`LITE_GATEWAY_GRADUATION_POLICY=rewards`; or a fixed list, `allowlist`) can graduate: the
creator account creates an L1 account with the keys the user's signer produced, delegates RC to
it, and the gateway relays the lite account's `link` (docs/api.md, "Graduation"). The keys
travel inside that `link`, which the lite account's **owner** authority signs: the gateway
creates the account with exactly those keys and repeats them in its answer, and a client reads
the account back (`database_api.find_accounts`) before reporting success. A posting-signed link
is `auth_failed`. Each DID gets one account: once a creation went out, a second `POST /graduate`
is `not_eligible` naming the created account, whose link the client relays through `POST /l2`.
Operator setup, once:

1. Pick a creator account (any account; it need not be a pool member) and set
   `LITE_GATEWAY_CREATOR_ACCOUNT` / `LITE_GATEWAY_CREATOR_ACTIVE_WIF`. Fund it with HIVE (each
   paid creation costs the median `account_creation_fee`) and give it HP for the RC it
   delegates. Claimed-account credits (`claim_account`) on it are used first.
2. **Make the creator an active account-authority of every pool account**, by hand, with each
   pool account's own active (or owner) key: add the creator to the pool account's active
   `account_auths` with a weight that alone meets the active threshold (e.g. `account_update2`
   or a wallet's "authorities" page). This is how the one active key the service holds signs
   the treasury's `convert`, `withdraw_vesting` and `transfer` on the pool accounts; a pool
   account without it is skipped by the treasury and named in a warning once per pass. (The
   reward claim is a posting operation, signed with the pool account's own posting key.)
3. **Add the creator's active public key to the creator's own posting authority.** `delegate_rc`
   is a posting operation, and hived no longer accepts an active signature for one; without
   this step the new accounts are created without the RC delegation (logged at ERROR).
4. `LITE_GATEWAY_GRADUATION_ENABLED=true`. Graduation stays off without a creator key and with
   the treasury off (`LITE_GATEWAY_TREASURY_INTERVAL_S=0`).

The **treasury pass** runs every `LITE_GATEWAY_TREASURY_INTERVAL_S` (default 3600 s) and never
blocks a graduation. Its buffer is the creator's liquid HIVE in median account creation fees.
Below `LITE_GATEWAY_TREASURY_BUFFER_FEES` (default 100) it, per pool account: claims the pending
rewards, starts a `convert` of the claimed HBD (3.5 days), powers down the claimed VESTS (added
to a running power-down; 13 weekly payouts), and transfers the liquid HIVE above
`LITE_GATEWAY_TREASURY_WORKING_BALANCE_HIVE` (default 5) to the creator. At or above the target
it stops the pool accounts' running power-downs (`withdraw_vesting 0`) — including one an
operator started by hand: the pass owns the pool accounts' power-downs. Every operation is
recorded in `lite_gateway.treasury_log` and logged.

The recovery is approximate and slow (conversions and power-downs take days), so watch
`/health.treasury`: `buffer_fees`, the amounts in flight, and `alert`, true below
`LITE_GATEWAY_TREASURY_LOW_WATER_FEES` (default 20), when the pass also logs at ERROR. Topping the
creator up by hand is the expected answer to an alert. `LITE_GATEWAY_GRADUATION_DAILY_CAP`
(default 20 per 24 h) bounds the spend; each creation is logged at WARN.

The HAF database must have the `l2_framework`, `lite_account` and `lite_posts` apps
installed (the service reads their schemas; it never writes them).

## Develop

```bash
pnpm lint && pnpm typecheck && pnpm test
LITE_GATEWAY_TEST_DB_URL=postgresql://haf_admin@host/haf_block_log pnpm test   # + schema integration test
docker build --build-arg NODE_VERSION=<NODE_IMAGE_VERSION> -t lite_gateway .
```

The image's Node version is hive/common-ci-configuration's `NODE_IMAGE_VERSION`
(`templates/base.gitlab-ci.yml`), which CI passes as `NODE_VERSION`; the Dockerfile has no
default, so a local build names it too (as does `scripts/run_e2e_test.sh` when it builds the
image itself: set `NODE_VERSION`).

### End to end

`scripts/run_e2e_test.sh` runs `tests/e2e/test_lite_gateway.py` under the HAF test-tools
harness inside a testnet HAF container: hived, HAF, the three apps (plus reputation_tracker,
which lite_posts requires and which is installed before it), the gateway schema and the
gateway itself (taken from a built image and run with the container's Node.js), then the
client above as the browser. It covers startup `register_gate`, a first reply that registers
the identity, a second reply, a root post, the root post queue (a re-signed, a cancelled and an
expired entry), edits, deletes, name availability and `/sync-status`.

```bash
HAF_TESTNET_IMAGE=registry.gitlab.syncad.com/hive/haf/testnet:pin-v-l2-c7f79db4@sha256:b4640649f8464cb5d3daa18dce1dd8630ce7f816bc3c90b817b105bf02051459 \
HAF_SRC_DIR=~/src/hive/haf L2_FRAMEWORK_DIR=~/src/hive/l2_framework \
LITE_ACCOUNT_DIR=~/src/hive/lite_account LITE_POSTS_DIR=~/src/hive/lite_posts \
REPUTATION_TRACKER_DIR=~/src/hive/reputation_tracker \
scripts/run_e2e_test.sh            # LITE_GATEWAY_IMAGE=... to test a registry image; KEEP_CONTAINER=1 to debug
```

CI (`.gitlab-ci.yml`): lint + typecheck, unit tests, the schema test against a throwaway
PostgreSQL, image build, then the end-to-end job above (plus a run under test custom_json
ids) against the image just built.
