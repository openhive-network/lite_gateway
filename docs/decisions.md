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

- Keep `did:lite:<name>`. The lite_account app's grammar today is
  `^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$` (3–63 chars, no dots, may start with a digit).
- **Decision: registrable names must also be valid L1 names** (hived's
  `check_account_name`: 3–16 chars, dot-separated segments of ≥3, letter first, letter/digit
  last) **and must not be an existing L1 account** at registration time.
  - The gateway enforces both now (`names/{name}/availability`, and `name_taken` on relay).
  - The lite_account app should enforce the same as a consensus rule (grammar change +
    `hive.<ctx>_accounts_view` lookup at the registration block) so every gateway agrees;
    tracked as a lite_account change.
  - The adjective-noun-number generator must be re-tuned to ≤16 chars.
- **Uniqueness over time is one-way only.** L1 does not know lite names, so an L1 account
  with the same name can be created _after_ the lite registration. Graduation therefore
  **may need a different name**: the flow tries the lite name first and otherwise asks the
  user for another; the `link` L2 op binds `did:lite:name → did:hive:whatever`, and the DID,
  not the name, is what attestations and history hang off.

## Edits and the gate binding

- A bridged comment can only be edited or deleted by the L1 account that posted it, so every
  post is bound to its gate account for life.
  - `posts(l1_author, permlink, did, attest_signer)` records the binding and the device key.
  - Retiring an account from the pool (`gateways.accepts_new = false`) keeps its key and its
    edit/delete duty; `enabled = false` (key removed) makes its posts read-only.
  - A client that posted through gateway A cannot edit through gateway B
    (`wrong_gateway`). Discovery of "which service owns gate X" is an open item: the
    cheapest answer is an optional `endpoint` in `register_gate` that lite-aware frontends
    can read from `lite_posts.bridge_gates`.
- Edits re-post with a new attestation and need `lite_posts` per-version attestation (plan
  §1.4) before they are enabled.
- Deletes carry a signed `retract_post` (new L2 op, lite_posts does not know it yet; the
  framework records a failed receipt, which is harmless and auditable).

## Still open

- Queue for root posts (re-sign at dequeue vs long validity): `root_queue` exists, unused.
- Authority lookups against the lite_account app from the service (lets any current posting
  key edit, not only the attesting device key).
- Tiered pools: modelled as several pools; promotion rules not written.
- CAPTCHA provider for the public deployment (Turnstile implemented; hCaptcha would be a
  second `CaptchaVerifier`).
- Payout options / beneficiaries on root posts (gateway policy; not set yet).
