-- lite_gateway state (migration 0001).
--
-- This schema is the gateway SERVICE's own state. It is NOT a HAF app context: nothing in
-- it is derived from blocks, nothing is rewound on forks, and it is never consulted by the
-- lite_account / lite_posts apps or by hivemind. It lives on the HAF server so the service
-- can join its bookkeeping against the lite_* schemas cheaply (name availability, receipts,
-- attested posts) with one connection and no second database to operate.
--
-- Applied by db/install_app.sh as haf_admin; the service connects as lite_gateway_owner.
CREATE SCHEMA IF NOT EXISTS lite_gateway;
SET search_path TO lite_gateway;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT        NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_schema_migrations PRIMARY KEY (version)
);

-- A pool is a named set of gateway accounts a request can be served by. Tiering (§6A.4 of
-- the analysis doc: probation / established / trusted) is modelled as several pools later;
-- v1 has one.
CREATE TABLE IF NOT EXISTS pools (
  name        TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  accepts_new BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT pk_pools PRIMARY KEY (name)
);
INSERT INTO pools (name, description) VALUES ('default', 'the public pool')
ON CONFLICT (name) DO NOTHING;

-- One row per L1 account whose posting key this service holds (the keys themselves are
-- NOT here: they come from the service's keys file). The scheduler claims a gateway by
-- bumping last_root_post_at / last_reply_at atomically, which is how hived's per-author
-- intervals (1 root post / 5 min, 1 reply / 3 s) are honoured across concurrent requests.
--
-- accepts_new = FALSE retires an account from NEW posts only. A bridged comment can only
-- ever be edited or deleted by the L1 account that posted it, so a retired account keeps
-- its key, its row and its edit/delete duty for as long as its posts exist.
CREATE TABLE IF NOT EXISTS gateways (
  account               TEXT        NOT NULL,
  pool                  TEXT        NOT NULL REFERENCES pools (name),
  enabled               BOOLEAN     NOT NULL DEFAULT TRUE,   -- key present in the current configuration
  accepts_new           BOOLEAN     NOT NULL DEFAULT TRUE,   -- FALSE = retired (edits/deletes only)
  last_root_post_at     TIMESTAMPTZ,
  last_reply_at         TIMESTAMPTZ,
  gate_registered_block INT,                                 -- cached from lite_posts.bridge_gates
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_gateways PRIMARY KEY (account)
);

-- Lite identities this service has relayed for. Chain truth about an identity is in the
-- lite_account app; this is the gateway's local view: tier, bans, registration we relayed
-- (so a second post seconds after the first does not wait for the HAF app to index it).
CREATE TABLE IF NOT EXISTS identities (
  did              TEXT        NOT NULL,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  tier             TEXT        NOT NULL DEFAULT 'probation',
  registered_at    TIMESTAMPTZ,                              -- we relayed its register_account
  registered_trx   TEXT,
  banned_at        TIMESTAMPTZ,
  banned_reason    TEXT,
  CONSTRAINT pk_identities PRIMARY KEY (did)
);

-- Per-identity, per-UTC-day counters; the limits live in the service configuration.
CREATE TABLE IF NOT EXISTS quota_ledger (
  did        TEXT NOT NULL,
  day        DATE NOT NULL,
  root_posts INT  NOT NULL DEFAULT 0,
  replies    INT  NOT NULL DEFAULT 0,
  social_ops INT  NOT NULL DEFAULT 0,
  CONSTRAINT pk_quota_ledger PRIMARY KEY (did, day)
);

-- Every bridged comment this service broadcast: which identity, which gateway account,
-- and the device key that signed the attestation. Edits and deletes route to the SAME
-- account (L1 identifies a comment by (author, permlink)) and, until authority lookups
-- against the lite_account app exist here, must be signed by the same key.
CREATE TABLE IF NOT EXISTS posts (
  l1_author     TEXT        NOT NULL,
  permlink      TEXT        NOT NULL,
  did           TEXT        NOT NULL,
  kind          TEXT        NOT NULL CHECK (kind IN ('root', 'reply')),
  pool          TEXT        NOT NULL,
  attest_signer TEXT        NOT NULL,   -- public key that signed the (latest) attest_post
  trx_id        TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  edited_at     TIMESTAMPTZ,
  deleted_at    TIMESTAMPTZ,
  CONSTRAINT pk_posts PRIMARY KEY (l1_author, permlink)
);
CREATE INDEX IF NOT EXISTS idx_posts_did ON posts (did, created_at DESC);

-- Root posts waiting for a gateway slot (implementation plan §1.2; the service does not
-- use it yet -- a busy pool currently answers pool_busy + retry_after).
CREATE TABLE IF NOT EXISTS root_queue (
  id         BIGSERIAL   NOT NULL,
  did        TEXT        NOT NULL,
  pool       TEXT        NOT NULL,
  gateway    TEXT,
  due_at     TIMESTAMPTZ NOT NULL,
  state      TEXT        NOT NULL DEFAULT 'queued'
             CHECK (state IN ('queued', 'ready', 'done', 'expired', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_root_queue PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_root_queue_due ON root_queue (state, due_at);

INSERT INTO schema_migrations (version) VALUES ('0001_init') ON CONFLICT (version) DO NOTHING;
