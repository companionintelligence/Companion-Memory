-- migrate:up
-- Owned by the existing account. Account erasure also removes these controls.
ALTER TABLE ci.users
  ADD COLUMN forecast_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN forecast_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN forecast_feedback jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN forecast_last_shared_with text,
  ADD COLUMN forecast_last_shared_at timestamptz;

-- migrate:down
ALTER TABLE ci.users
  DROP COLUMN forecast_last_shared_at,
  DROP COLUMN forecast_last_shared_with,
  DROP COLUMN forecast_generation,
  DROP COLUMN forecast_feedback,
  DROP COLUMN forecast_preferences;
