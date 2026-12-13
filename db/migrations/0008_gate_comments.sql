-- lite_gateway migration 0008: the permlinks of a gate's comments on chain, as far as HAF has
-- made them irreversible.
--
-- HAF has no index on a comment's permlink, so telling whether the gate already has a comment
-- on a permlink from HAF alone reads the body of every comment operation the gate ever made.
-- gate_comments keeps the (author, permlink) of each such operation in an irreversible block
-- (edits and comments deleted on chain included: they hold the permlink forever), and
-- gate_comment_scans the author's highest account_op_seq_no (hive.account_operations_view)
-- whose comment operations are in gate_comments. The permlink check reads only the author's
-- operations past that number from HAF, and copies the irreversible ones here as it goes.
-- Only irreversible operations are copied: a fork can drop a reversible one and give its
-- sequence number to another operation.
SET search_path TO lite_gateway;

CREATE TABLE IF NOT EXISTS gate_comments (
  author   TEXT NOT NULL,
  permlink TEXT NOT NULL,
  CONSTRAINT pk_gate_comments PRIMARY KEY (author, permlink)
);

CREATE TABLE IF NOT EXISTS gate_comment_scans (
  author            TEXT   NOT NULL,
  account_op_seq_no BIGINT NOT NULL,
  CONSTRAINT pk_gate_comment_scans PRIMARY KEY (author)
);

INSERT INTO schema_migrations (version) VALUES ('0008_gate_comments') ON CONFLICT (version) DO NOTHING;
