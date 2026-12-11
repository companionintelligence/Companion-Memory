-- Record how many replays of a dead letter's work came before it failed.
--
-- A replay sends the letter's payload again under the singleton key
-- `dead-letter-replay:<letter id>`. pg-boss copies that key onto the
-- dead-letter copy it makes when the replayed job fails for good. The reaper
-- reads the key and files the new letter with its parent's count plus one, so
-- a chain of replays that keeps failing counts up instead of starting from
-- nothing each time. The automatic rerun of search-index letters stops at a
-- fixed count; without this column a model that keeps failing would have it
-- rerun the same work forever.
--
-- Existing letters start at 0, because nothing recorded their history. A NOT
-- NULL column with a constant default is a catalog-only change since Postgres
-- 11, so this rewrites no rows.

-- migrate:up
ALTER TABLE ci.pipeline_dead_letters
  ADD COLUMN IF NOT EXISTS replay_count integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN ci.pipeline_dead_letters.replay_count IS
  'Replays of this work that came before this failure: 0 for a job that failed on its first run, the replayed letter''s count plus one for a job a replay sent again. The automatic search-index rerun leaves a letter alone once this reaches its limit.';

-- migrate:down
ALTER TABLE ci.pipeline_dead_letters DROP COLUMN IF EXISTS replay_count;
