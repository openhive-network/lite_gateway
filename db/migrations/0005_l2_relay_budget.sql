-- lite_gateway migration 0005: separate per-DID windows for relayed L2 transactions.
--
-- `budget` names the window a relay counts against: 'l2' (LITE_GATEWAY_L2_RATE, the social
-- ops) or 'authority' (LITE_GATEWAY_AUTHORITY_RATE, lite_account.update_authority), so a
-- burst of follows cannot spend an account's key edits and the reverse. Rows written before
-- this migration are social relays.
SET search_path TO lite_gateway;

ALTER TABLE l2_relays ADD COLUMN IF NOT EXISTS budget TEXT NOT NULL DEFAULT 'l2';
DROP INDEX IF EXISTS idx_l2_relays_did;
CREATE INDEX IF NOT EXISTS idx_l2_relays_did_budget ON l2_relays (did, budget, relayed_at DESC);

INSERT INTO schema_migrations (version) VALUES ('0005_l2_relay_budget') ON CONFLICT (version) DO NOTHING;
