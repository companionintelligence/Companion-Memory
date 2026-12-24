-- migrate:up
-- ci.position was keyed (time, user_id): one fix per person per instant. An export of saved places
-- gives every place the time of the export, and an album can give every photo one second, so all but
-- one place per instant was dropped, and the import still reported success.
-- 20260707045911_add_position_provenance_triple left the key change for later. This is it.
--
-- The key is now (time, id); `time` is in it only because TimescaleDB wants the partitioning column in
-- every unique index. A re-import is kept from storing a fix twice by:
--   * the unique index below, for a fix that carries a provenance triple;
--   * PositionService.create, which matches a fix without one on (time, place) under a per-user lock.
--
-- Existing data cannot break either: the old key allowed one row per (time, user_id). Fixes dropped
-- before this ran are not restored by it. Importing the same file again in Memory adds them;
-- POST /v1/positions does not, because it counts a record it has captured before as a duplicate.
--
-- Cost: ACCESS EXCLUSIVE on the table and its chunks while two indexes are built, at migrate time,
-- when the API is not up yet. Compressed chunks stay compressed, except where a NULL id is filled.

-- No row written by PositionService has a NULL id, so this normally changes nothing. It is guarded
-- because an UPDATE unpacks every compressed batch it has to look in, and TimescaleDB stops a
-- transaction after 100,000 unpacked rows. The limit is lifted for this transaction only.
SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ci.position WHERE id IS NULL) THEN
    UPDATE ci.position SET id = ci.gen_uuid_v7() WHERE id IS NULL;
  END IF;
END $$;

ALTER TABLE ci.position ALTER COLUMN id SET DEFAULT ci.gen_uuid_v7();
ALTER TABLE ci.position ALTER COLUMN id SET NOT NULL;

-- Reads by person and time keep position_user_id_time_idx.
ALTER TABLE ci.position DROP CONSTRAINT position_pkey;
ALTER TABLE ci.position ADD CONSTRAINT position_pkey PRIMARY KEY (time, id);

CREATE UNIQUE INDEX position_source_triple_uniq
  ON ci.position (user_id, time, source_type, source_system, source_id)
  WHERE source_id IS NOT NULL;

-- The search backfill resumes from (time, user_id), which no longer names one row. A checkpoint
-- already saved means every fix at that instant was read, which the highest uuid says.
ALTER TABLE ci_search.position_backfill_checkpoints
  ADD COLUMN after_id uuid NOT NULL DEFAULT 'ffffffff-ffff-ffff-ffff-ffffffffffff';

-- migrate:down
-- Fails, changing nothing, once two fixes share an instant: the old key cannot hold them, and which one
-- to delete is not a migration's choice. This lists them:
--   SELECT user_id, time, count(*) FROM ci.position GROUP BY 1, 2 HAVING count(*) > 1;
ALTER TABLE ci.position DROP CONSTRAINT position_pkey;
ALTER TABLE ci.position ADD CONSTRAINT position_pkey PRIMARY KEY (time, user_id);

DROP INDEX ci.position_source_triple_uniq;

ALTER TABLE ci.position ALTER COLUMN id DROP NOT NULL;
ALTER TABLE ci.position ALTER COLUMN id DROP DEFAULT;

ALTER TABLE ci_search.position_backfill_checkpoints DROP COLUMN after_id;
