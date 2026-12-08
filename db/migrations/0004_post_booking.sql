-- lite_gateway migration 0004: a new post books its permlink before it is broadcast.
--
-- A new post's permlink is checked at admission, well before its gate slot is free, and the
-- slot is a time interval, not a lock held until the post is recorded. So once the slot is
-- held, the post inserts its posts row with trx_id NULL (the booking), broadcasts, and sets
-- trx_id; a broadcast that fails deletes the booking. The primary key makes the booking the
-- last word on whether the permlink is free: of two new posts for one (gate, permlink), only
-- one goes out, where hived would otherwise apply the second as an edit of the first.
--
-- trx_id NULL: booked, the broadcast not (yet) answered. Such a row cannot be edited or deleted.
SET search_path TO lite_gateway;

ALTER TABLE posts ALTER COLUMN trx_id DROP NOT NULL;

INSERT INTO schema_migrations (version) VALUES ('0004_post_booking') ON CONFLICT (version) DO NOTHING;
