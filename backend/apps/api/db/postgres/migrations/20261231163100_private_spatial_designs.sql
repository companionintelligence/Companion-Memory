-- migrate:up

-- Never discover these drafts in the account archive or publish them as
-- visit observations. The parent conversation is removed on a visit revision,
-- withdrawal, hard deletion or account removal, including by older servers.
CREATE TABLE ci.spatial_designs (
    review_owner uuid NOT NULL,
    before_id text NOT NULL,
    after_id text NOT NULL,
    record text NOT NULL CHECK (record IN ('a', 'b')),
    scope uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
    design jsonb CHECK (design IS NULL OR jsonb_typeof(design) = 'object'),
    history jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
        jsonb_typeof(history) = 'array' AND jsonb_array_length(history) <= 12
        AND (design IS NULL) = (history = '[]'::jsonb)
    ),
    PRIMARY KEY (review_owner, before_id, after_id, record),
    FOREIGN KEY (review_owner, before_id, after_id)
      REFERENCES ci.spatial_dialogues (review_owner, before_id, after_id) ON DELETE CASCADE
);

-- One generation per attached plan. Replacing a plan rotates its scope
-- only after clearing any proposals. A later identical reattachment
-- must have a different scope, even if both generations are still at v0.
CREATE FUNCTION ci.reset_spatial_designs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    has_drafts boolean;
BEGIN
    IF NEW.plans IS NOT DISTINCT FROM OLD.plans THEN
        RETURN NULL;
    END IF;
    -- Even a previous API version editing the dialogue must not silently
    -- discard a proposal. A withdrawal or account removal deletes the
    -- parent row and still cascades unconditionally.
    WITH removed AS (
      DELETE FROM ci.spatial_designs
      WHERE review_owner = NEW.review_owner AND before_id = NEW.before_id AND after_id = NEW.after_id
        AND ((record = 'a' AND OLD.plans->0 IS DISTINCT FROM NEW.plans->0)
          OR (record = 'b' AND OLD.plans->1 IS DISTINCT FROM NEW.plans->1))
      RETURNING design IS NOT NULL AS saved
    ) SELECT bool_or(saved) INTO has_drafts FROM removed;
    IF has_drafts THEN
        RAISE EXCEPTION 'Clear affected designs before replacing a plan'
          USING ERRCODE = '23514', CONSTRAINT = 'spatial_design_attached';
    END IF;
    IF NEW.plans IS NOT NULL THEN
        INSERT INTO ci.spatial_designs (review_owner, before_id, after_id, record)
        VALUES (NEW.review_owner, NEW.before_id, NEW.after_id, 'a'),
               (NEW.review_owner, NEW.before_id, NEW.after_id, 'b')
        ON CONFLICT (review_owner, before_id, after_id, record) DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER reset_spatial_designs
AFTER INSERT OR UPDATE OF plans ON ci.spatial_dialogues
FOR EACH ROW
EXECUTE FUNCTION ci.reset_spatial_designs();

INSERT INTO ci.spatial_designs (review_owner, before_id, after_id, record)
SELECT review_owner, before_id, after_id, p.record
FROM ci.spatial_dialogues CROSS JOIN (VALUES ('a'), ('b')) p(record)
WHERE plans IS NOT NULL;

-- migrate:down

DROP TRIGGER reset_spatial_designs ON ci.spatial_dialogues;
DROP FUNCTION ci.reset_spatial_designs();
DROP TABLE ci.spatial_designs;
