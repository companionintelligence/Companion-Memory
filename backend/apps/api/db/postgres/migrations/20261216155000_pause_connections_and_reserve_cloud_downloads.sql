-- migrate:up
-- A new or abandoned authorization is also inactive. Never infer a pause
-- from that flag or from the presence of old credentials.
ALTER TABLE ci.connections ADD COLUMN sync_paused_at timestamptz;
ALTER TABLE ci.connections ADD CONSTRAINT connections_paused_is_inactive
  CHECK (sync_paused_at IS NULL OR NOT active);

-- Shared by every download worker on this appliance. No account, OAuth or
-- filename data. Abandoned claims expire even after an unclean shutdown.
CREATE TABLE ci_etl.cloud_download_reservations (
  drop_id uuid PRIMARY KEY,
  projected_bytes bigint NOT NULL CHECK (projected_bytes >= 0),
  expires_at timestamptz NOT NULL
);

-- migrate:down
DROP TABLE ci_etl.cloud_download_reservations;
ALTER TABLE ci.connections DROP CONSTRAINT connections_paused_is_inactive;
ALTER TABLE ci.connections DROP COLUMN sync_paused_at;
