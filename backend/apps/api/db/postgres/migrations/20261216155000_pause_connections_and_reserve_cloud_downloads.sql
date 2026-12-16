-- migrate:up
-- A new or abandoned authorization is also inactive. Never infer a pause
-- from that flag or from the presence of old credentials.
ALTER TABLE ci.connections ADD COLUMN sync_paused_at timestamptz;
ALTER TABLE ci.connections ADD CONSTRAINT connections_paused_is_inactive
  CHECK (sync_paused_at IS NULL OR NOT active);

-- Every worker accounts for all reservations. Only the owner can renew or
-- release a claim. Account erasure removes abandoned claims immediately.
-- Expiry handles a worker crash without exposing filenames or credentials.
CREATE TABLE ci_etl.cloud_download_reservations (
  user_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
  drop_id uuid NOT NULL,
  PRIMARY KEY (user_id, drop_id),
  projected_bytes bigint NOT NULL CHECK (projected_bytes >= 0),
  expires_at timestamptz NOT NULL
);

-- migrate:down
DROP TABLE ci_etl.cloud_download_reservations;
ALTER TABLE ci.connections DROP CONSTRAINT connections_paused_is_inactive;
ALTER TABLE ci.connections DROP COLUMN sync_paused_at;
