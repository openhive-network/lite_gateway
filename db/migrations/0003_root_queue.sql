-- lite_gateway migration 0003: the root-post queue.
--
-- A root post whose gate slot is taken is queued instead of refused. The queue is per pool
-- and FIFO by created_at. When a gate frees, the head entry becomes 'ready' with a
-- reservation on that gate (gate_account, ready_until); the client re-signs its attestation
-- for it and posts through POST /queue/:queue_id/post. queue_id is the client's ticket:
-- possession is the authorization, so the integer id is never exposed.
--
-- request holds the validated relay request (attester, comment, attest_tx, register_tx?,
-- client_id?); content_hash is that comment's hash, which a re-signed request must keep.
--
-- The 0001 table of the same name was never written to; it is replaced, not altered.
SET search_path TO lite_gateway;

DROP TABLE IF EXISTS root_queue;
CREATE TABLE root_queue (
  id           BIGSERIAL   NOT NULL,
  queue_id     UUID        NOT NULL DEFAULT gen_random_uuid(),
  did          TEXT        NOT NULL,
  pool         TEXT        NOT NULL,
  request      JSONB       NOT NULL,
  permlink     TEXT        NOT NULL,   -- the attestation's permlink; the posted one once done
  content_hash BYTEA       NOT NULL,
  state        TEXT        NOT NULL DEFAULT 'queued'
               CHECK (state IN ('queued', 'ready', 'done', 'expired', 'cancelled')),
  due_at       TIMESTAMPTZ NOT NULL,   -- the client's estimate; ordering is created_at
  gate_account TEXT,
  ready_at     TIMESTAMPTZ,
  ready_until  TIMESTAMPTZ,
  trx_id       TEXT,
  reason       TEXT
               CHECK (reason IS NULL OR reason IN ('sign_window_elapsed', 'wait_exceeded', 'cancelled')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_root_queue PRIMARY KEY (id),
  CONSTRAINT uq_root_queue_queue_id UNIQUE (queue_id),
  CONSTRAINT root_queue_ready_check
    CHECK (state <> 'ready' OR (gate_account IS NOT NULL AND ready_at IS NOT NULL AND ready_until IS NOT NULL))
);
CREATE INDEX idx_root_queue_pool ON root_queue (pool, state, created_at);
CREATE INDEX idx_root_queue_ready ON root_queue (state, ready_until);
-- At most one reservation per gate: the scheduler can never hand a gate to two entries.
CREATE UNIQUE INDEX uq_root_queue_reservation ON root_queue (gate_account) WHERE state = 'ready';

INSERT INTO schema_migrations (version) VALUES ('0003_root_queue') ON CONFLICT (version) DO NOTHING;
