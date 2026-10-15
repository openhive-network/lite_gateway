# Running in the haf_api_node stack

The service follows the pattern of `status-api` (a Node service, not PostgREST): one
container, Swagger labels, a haproxy port for the shared healthcheck agent, a varnish route.
`haf_api_node/lite_gateway.yaml` is the compose include. The remaining lines go into the
stack's own files:

1. `compose.yml` → add `- lite_gateway.yaml` to `include:`.
2. `caddy/Caddyfile.tmpl` → add `/lite-gateway-api/*` to the `@rest_apis` path matcher.
3. `varnish/default.vcl`:
   ```
   backend lite_gateway { .host = "haproxy"; .port = "7016"; }
   ...
   } elseif (req.url ~ "^/lite-gateway-api/") {
       set req.url = regsub(req.url, "^/lite-gateway-api/(.*)$", "/\1");
       set req.backend_hint = lite_gateway;
       # NO recv_cachable_post here: every POST is a write (broadcast)
   ```
   and `hash_data("lite-gateway-api")` in `vcl_hash`. Do not add the backend to the
   `vcl_backend_response` Content-Range strip (it is not PostgREST).
4. `haproxy/30-proxies.cfg`:
   ```
   frontend lite-gateway-in-7016
     bind *:7016
     option http-server-close
     default_backend lite-gateway

   backend lite-gateway
     balance roundrobin
     option httpchk
     http-check connect
     http-check send meth GET uri /health
     http-check expect status 200
     server-template lite-gateway 1 lite-gateway:3000 check agent-check agent-addr haproxy-healthchecks agent-port 7016 agent-inter 10s
   ```
5. `healthchecks/checks/lite_gateway.sh` → `check_sync_status "lite_gateway" 60 "http://lite-gateway:3000/sync-status"`
   (the service reports the `lite_posts` context's head block).
6. Keys: put the pool accounts' posting keys in `lite_gateway_keys.json` next to `.env`
   (format: `keys.example.json`) or point `LITE_GATEWAY_KEYS_FILE` at it; it is mounted as a
   compose secret.
7. Prerequisite apps: `l2_framework`, `lite_account`, `lite_posts` installed in the same HAF
   (compose entries for them are not written yet; install by hand or add them first).

Port 7016 is the next free one after `proxy-whitelist` (7015); adjust if the stack has moved on.
