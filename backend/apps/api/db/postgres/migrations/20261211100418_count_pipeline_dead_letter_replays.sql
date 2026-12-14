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
--
-- The rerun looks every five minutes for the oldest search-index letters that
-- were never replayed and are under its limit. The (queue, failed_at) index
-- can only narrow that to the queue, so each tick would walk every letter the
-- queue ever filed, replayed ones and capped ones included, and the table is
-- largest right after the outage that filled it. The partial index below holds
-- only the letters the rerun can still pick. Its `replay_count < 3` has to
-- match SEARCH_INDEX_RERUN_LIMIT: the planner proves the predicate from the
-- limit the query binds, and a higher limit would stop it using the index.
-- It is built inside the migration's transaction like its replayed_at
-- siblings, so new letters wait for the one pass the build makes over the
-- table.

-- migrate:up
ALTER TABLE ci.pipeline_dead_letters
  ADD COLUMN IF NOT EXISTS replay_count integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN ci.pipeline_dead_letters.replay_count IS
  'Replays of this work that came before this failure: 0 for a job that failed on its first run, the replayed letter''s count plus one for a job a replay sent again. The automatic search-index rerun leaves a letter alone once this reaches its limit.';

CREATE INDEX IF NOT EXISTS pipeline_dead_letters_rerun_due_idx
  ON ci.pipeline_dead_letters (queue, failed_at)
  WHERE replayed_at IS NULL AND replay_count < 3;

COMMENT ON INDEX ci.pipeline_dead_letters_rerun_due_idx IS
  'Serves the automatic search-index rerun: letters never replayed and under its limit, oldest first. The 3 is SEARCH_INDEX_RERUN_LIMIT.';

-- migrate:down
DROP INDEX IF EXISTS ci.pipeline_dead_letters_rerun_due_idx;

ALTER TABLE ci.pipeline_dead_letters DROP COLUMN IF EXISTS replay_count;
