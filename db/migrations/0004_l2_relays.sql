-- lite_gateway migration 0004: relayed L2 transactions (POST /l2).
--
-- One row per lite-signed L2 transaction the gateway broadcast as a custom_json: the audit log,
-- and the per-DID rate limiter's window (LITE_GATEWAY_L2_RATE counts these rows). A row is
-- written before the broadcast with gate and trx_id NULL, so concurrent relays of one DID count
-- against each other; it gets both once broadcast and is deleted when the relay fails.
SET search_path TO lite_gateway;

CREATE TABLE IF NOT EXISTS l2_relays (
  id         BIGSERIAL   NOT NULL,
  did        TEXT        NOT NULL,
  app        TEXT        NOT NULL,
  methods    TEXT[]      NOT NULL,
  gate       TEXT,
  trx_id     TEXT,
  relayed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_l2_relays PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_l2_relays_did ON l2_relays (did, relayed_at DESC);

INSERT INTO schema_migrations (version) VALUES ('0004_l2_relays') ON CONFLICT (version) DO NOTHING;
