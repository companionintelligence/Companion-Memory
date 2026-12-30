-- migrate:up
-- Extend the existing owner-scoped Timescale hypertable in place. No historical
-- backfill can recover a decision made after prior correction. Old sidecars
-- omit all three columns and continue to write probability-only forecasts.
SET LOCAL lock_timeout = '5s';

ALTER TABLE hbpe.prediction_log
  ADD COLUMN forecast_id UUID,
  ADD COLUMN predicted_l0 TEXT,
  ADD COLUMN decision_policy TEXT;

COMMENT ON COLUMN hbpe.prediction_log.forecast_id IS
  'Opaque identifier shared by the slots of one issued forecast. Always scope reads by user_id.';
COMMENT ON COLUMN hbpe.prediction_log.predicted_l0 IS
  'The L0 decision returned to the client, potentially different from argmax(l0_probs).';
COMMENT ON COLUMN hbpe.prediction_log.decision_policy IS
  'Versioned rule used to choose predicted_l0 from the forecast distribution.';

-- Do not scan old chunks. Validate new writes and preserve the original
-- issuance on every update. The nightly job can still write actual_l0..2.
CREATE FUNCTION hbpe.guard_forecast_issuance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.forecast_id IS NOT NULL OR NEW.forecast_id IS NOT NULL)
       AND ROW(OLD.id, OLD.user_id, OLD.predicted_at, OLD.horizon_start,
               OLD.bucket_index, OLD.model_version, OLD.l0_probs, OLD.l1_probs, OLD.l2_probs,
               OLD.forecast_id, OLD.predicted_l0, OLD.decision_policy)
           IS DISTINCT FROM
           ROW(NEW.id, NEW.user_id, NEW.predicted_at, NEW.horizon_start,
               NEW.bucket_index, NEW.model_version, NEW.l0_probs, NEW.l1_probs, NEW.l2_probs,
               NEW.forecast_id, NEW.predicted_l0, NEW.decision_policy) THEN
      RAISE EXCEPTION 'A forecast issuance cannot be changed' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF num_nonnulls(NEW.forecast_id, NEW.predicted_l0, NEW.decision_policy) <> 0
     AND (NEW.forecast_id IS NULL OR NEW.predicted_l0 IS NULL OR NEW.decision_policy IS NULL
          OR btrim(NEW.decision_policy) = '' OR NOT (NEW.l0_probs ? NEW.predicted_l0)) THEN
    RAISE EXCEPTION 'A forecast issuance needs an ID, a returned label and a policy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_forecast_issuance
  BEFORE INSERT OR UPDATE OF id, user_id, predicted_at, horizon_start, bucket_index,
    model_version, l0_probs, l1_probs, l2_probs, forecast_id, predicted_l0, decision_policy
  ON hbpe.prediction_log
  FOR EACH ROW EXECUTE FUNCTION hbpe.guard_forecast_issuance();

-- migrate:down
-- Prefer an application-only rollback. Removing these columns discards
-- issuance evidence, but retains probability vectors and observed labels.
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS guard_forecast_issuance ON hbpe.prediction_log;
DROP FUNCTION IF EXISTS hbpe.guard_forecast_issuance();
ALTER TABLE hbpe.prediction_log
  DROP COLUMN IF EXISTS decision_policy,
  DROP COLUMN IF EXISTS predicted_l0,
  DROP COLUMN IF EXISTS forecast_id;
