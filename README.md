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
| `service/`               | the gateway HTTP service (Node 22 / TypeScript / Fastify / PostgreSQL)                                |
| `packages/lite-account/` | `@hiveio/lite-account`: the protocol package frontends and the service share (moved here from Denser) |
| `db/`                    | the service's PostgreSQL schema (`lite_gateway`, not a HAF context) and installer                     |
| `haf_api_node/`          | compose include + notes for running it in the haf_api_node stack                                      |
| `docs/`                  | architecture, API contract, decisions                                                                 |

Design and plan live in the HAF repo: `docs/investigations/2026-10-09-lite-accounts-full-posting-experience.md`
and `2026-10-15-lite-accounts-implementation-plan.md` (this service is its Phase 1).

## What the service does

- **Relays** replies (`POST /reply`) and root posts (`POST /post`): validates the L2
  transactions (attestation signed by the lite posting key over the exact content, unsigned
  `register_account` on the first post), applies per-identity daily quotas and the gate
  account's hived posting intervals, broadcasts one L1 transaction signed with the gate's
  posting key, records the post.
- **Pools** several gate accounts and tells clients which one to sign for (`GET /gates/next`).
  hived allows one root post per author per 5 minutes and one reply per 3 seconds, so
  throughput scales with the pool.
- **Edits and deletes** (`POST /edit`, `POST /delete`) go to the account that posted the
  original: L1 identifies a comment by (author, permlink), so a post is bound to its gate
  account for life. Off by default until `lite_posts` supports per-version attestation.
- **Registration policy**: optional CAPTCHA, and a lite name must be free in both the lite
  registry and L1 accounts (`GET /names/{name}/availability`), so it can be carried over at
  graduation.
- **Self-registers** each pool account as a gate (`register_gate`) on start.
- Serves its **OpenAPI** document at `/` for the haf_api_node Swagger UI, plus `/health` and
  the uniform `/sync-status`.

Keys: only the accounts' **posting** keys, from a JSON file (`keys.example.json`). Graduation
(`account_create`, active key) is a later phase with separate custody.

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

The HAF database must have the `l2_framework`, `lite_account` and `lite_posts` apps
installed (the service reads their schemas; it never writes them).

## Develop

```bash
pnpm lint && pnpm typecheck && pnpm test
LITE_GATEWAY_TEST_DB_URL=postgresql://haf_admin@host/haf_block_log pnpm test   # + schema integration test
docker build -t lite_gateway .
```

CI (`.gitlab-ci.yml`): lint + typecheck, unit tests, the schema test against a throwaway
PostgreSQL, image build. An end-to-end job against a testnet HAF with the apps installed is
the next addition (see docs/architecture.md, "Testing").
