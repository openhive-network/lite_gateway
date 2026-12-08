-- lite_gateway migration 0007: the replay store.
--
-- One row per lite-signed L2 transaction the gateway relayed (an attestation, a retraction, a
-- tombstone attestation, a POST /l2 transaction, a graduation's link), keyed by its L2 digest
-- (sha256(chain_id || JCS(signed fields)), what its signatures cover). A transaction whose
-- digest is here is refused with `replayed`. A row is written in the same database transaction
-- that charges the request's quota or budget, deleted again when the relay does not go out,
-- and purged once `expiration` (the transaction's own) has passed: an expired transaction is
-- refused before this table is read.
SET search_path TO lite_gateway;

CREATE TABLE IF NOT EXISTS relayed_digests (
  digest     TEXT        NOT NULL,
  app        TEXT        NOT NULL,
  expiration TIMESTAMPTZ NOT NULL,
  relayed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_relayed_digests PRIMARY KEY (digest)
);
CREATE INDEX IF NOT EXISTS idx_relayed_digests_expiration ON relayed_digests (expiration);

INSERT INTO schema_migrations (version) VALUES ('0007_relayed_digests') ON CONFLICT (version) DO NOTHING;
