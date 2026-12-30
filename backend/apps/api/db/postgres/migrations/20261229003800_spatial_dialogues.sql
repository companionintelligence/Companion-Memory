-- migrate:up

-- A clear retains a generation counter and any separately approved plans.
-- Replaying an older append must never re-create forgotten text.
CREATE TABLE ci.spatial_dialogues (
    -- Old archive exporters auto-discover user_id and owner_user_id. Keep
    -- this private table out of their discovery even during a rolling upgrade.
    review_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    before_id text NOT NULL,
    after_id text NOT NULL,
    before_revision integer NOT NULL CHECK (before_revision > 0),
    after_revision integer NOT NULL CHECK (after_revision > 0),
    version integer NOT NULL CHECK (version > 0),
    turns jsonb NOT NULL CHECK (jsonb_typeof(turns) = 'array' AND jsonb_array_length(turns) <= 24),
    plans jsonb CHECK (plans IS NULL OR (jsonb_typeof(plans) = 'array' AND jsonb_array_length(plans) = 2)),
    PRIMARY KEY (review_owner, before_id, after_id),
    FOREIGN KEY (review_owner, before_id) REFERENCES ci.reviewed_spatial_visits(user_id, visit_id) ON DELETE CASCADE,
    FOREIGN KEY (review_owner, after_id) REFERENCES ci.reviewed_spatial_visits(user_id, visit_id) ON DELETE CASCADE,
    CHECK (before_id <> after_id)
);
CREATE INDEX spatial_dialogues_by_after ON ci.spatial_dialogues (review_owner, after_id);

-- Withdrawal is a tombstone update, not a row deletion. Discard history in
-- the same transaction on either withdrawal or revision, even by an older
-- instance of the publisher. An identical upload retry keeps the dialogue.
CREATE FUNCTION ci.drop_changed_spatial_dialogues() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM ci.spatial_dialogues
    WHERE review_owner = OLD.user_id AND (before_id = OLD.visit_id OR after_id = OLD.visit_id);
    RETURN NULL;
END;
$$;

CREATE TRIGGER drop_changed_spatial_dialogues
AFTER UPDATE ON ci.reviewed_spatial_visits
FOR EACH ROW WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot OR OLD.revision <> NEW.revision)
EXECUTE FUNCTION ci.drop_changed_spatial_dialogues();

-- migrate:down

DROP TRIGGER drop_changed_spatial_dialogues ON ci.reviewed_spatial_visits;
DROP FUNCTION ci.drop_changed_spatial_dialogues();
DROP TABLE ci.spatial_dialogues;
