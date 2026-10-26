-- lite_gateway migration 0006: graduation attempts and the treasury log.
--
-- graduations: one row per POST /graduate that got past the checks costing nothing (policy,
-- name). It is written before the creation broadcast, so concurrent attempts count against the
-- per-DID hourly limit (every row) and the daily cap (rows whose creation did not fail);
-- path / fee / create_trx_id are set once the account exists, link_trx_id once the link went
-- out; a row whose creation was refused on chain is kept with failed = TRUE.
--
-- treasury_log: every operation the treasury pass broadcast, signed by the creator's active
-- key as an account-authority of the pool account (or of the creator itself). amount is the
-- decimal amount with its symbol ("12.345 HBD"), as the operation carried it.
SET search_path TO lite_gateway;

CREATE TABLE IF NOT EXISTS graduations (
  id            BIGSERIAL   NOT NULL,
  did           TEXT        NOT NULL,
  account       TEXT        NOT NULL,
  attempted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  path          TEXT,
  fee           TEXT,
  create_trx_id TEXT,
  link_trx_id   TEXT,
  failed        BOOLEAN     NOT NULL DEFAULT FALSE,
  CONSTRAINT pk_graduations PRIMARY KEY (id),
  CONSTRAINT ck_graduations_path CHECK (path IS NULL OR path IN ('claimed', 'paid'))
);
CREATE INDEX IF NOT EXISTS idx_graduations_did ON graduations (did, attempted_at DESC);
CREATE INDEX IF NOT EXISTS idx_graduations_attempted ON graduations (attempted_at DESC);

CREATE TABLE IF NOT EXISTS treasury_log (
  id      BIGSERIAL   NOT NULL,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  account TEXT        NOT NULL,
  op      TEXT        NOT NULL,
  amount  TEXT        NOT NULL,
  trx_id  TEXT        NOT NULL,
  CONSTRAINT pk_treasury_log PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS idx_treasury_log_at ON treasury_log (at DESC);

INSERT INTO schema_migrations (version) VALUES ('0006_treasury_log') ON CONFLICT (version) DO NOTHING;
