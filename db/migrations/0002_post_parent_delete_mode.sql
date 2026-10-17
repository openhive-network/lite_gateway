-- lite_gateway migration 0002: what a delete needs to know about a post.
--
-- parent_author / parent_permlink: the comment's parent as relayed (root posts: '' and the
-- category). When hived refuses delete_comment, the gateway blank-edits the comment to the
-- tombstone content instead, and an edit cannot move a comment, so the tombstone needs the
-- parent. NULL for rows relayed before this migration; those posts cannot be tombstoned.
--
-- delete_mode: how the post was removed -- 'l1_delete' (the gate's delete_comment landed)
-- or 'tombstone' (L1 refused it; the gate re-posted the tombstone content).
SET search_path TO lite_gateway;

ALTER TABLE posts ADD COLUMN IF NOT EXISTS parent_author   TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS parent_permlink TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS delete_mode     TEXT;
ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_delete_mode_check;
ALTER TABLE posts ADD CONSTRAINT posts_delete_mode_check
  CHECK (delete_mode IS NULL OR (delete_mode IN ('l1_delete', 'tombstone') AND deleted_at IS NOT NULL));

INSERT INTO schema_migrations (version) VALUES ('0002_post_parent_delete_mode') ON CONFLICT (version) DO NOTHING;
