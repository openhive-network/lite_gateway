# Running in the haf_api_node stack

The stack integration lives in haf_api_node itself (branch `efrias/lite-stack` until merged):
compose includes `l2_framework.yaml`, `lite_account.yaml`, `lite_posts.yaml` and
`lite_gateway.yaml` under the `lite` profile, the HAF access rules for their containers,
the `/lite-gateway-api/` route (caddy, varnish backend on haproxy port 7017, haproxy backend
with an httpchk on `/health`) and the variables documented in its `.env.example` under
"Lite accounts".

Deployment notes:

- **HAF image**: must carry the L2 primitives (`hive.l2_transaction_digest`,
  `hive.l2_pubkey_to_bytea`), i.e. HAF develop since haf!1014 (`HAF_IMAGE`/`HAF_VERSION`
  overridden) until a release includes them. The extension updates in place; no replay.
- **Framework**: `l2_framework` always syncs from genesis (L1 authorities); about an hour
  on mainnet with its batching stages.
- **Lite apps**: `LITE_START_BLOCK=head` on a fresh deployment or a new namespace scans
  only from install time. A test deployment sets `LITE_ACCOUNT_APP_ID=lite_account_test`
  and `LITE_POSTS_APP_ID=lite_posts_test` so its traffic never lands in the release
  namespace; the gateway reads the same variables.
- **Keys**: the pool accounts' posting keys go in `lite_gateway_keys.json` next to `.env`
  (format: `keys.example.json`, chmod 600); it is mounted as a compose secret, never in
  the environment.
- **Healthcheck agent**: the gateway exposes `/sync-status` (the `lite_posts` context's
  head block) for a future `haproxy-healthchecks` entry; the backend currently relies on
  the httpchk only.
