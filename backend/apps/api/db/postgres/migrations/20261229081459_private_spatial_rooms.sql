-- migrate:up

-- Room-local geometry is separate from the conversation. Changing a guide or
-- appending a reply must not re-send a mesh or change its concurrency token.
-- A read allocates a private namespace for device-local handles, never the
-- handle itself. A clear retains that namespace and the new generation.
CREATE TABLE ci.spatial_rooms (
    review_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    before_id text NOT NULL,
    after_id text NOT NULL,
    before_revision integer NOT NULL CHECK (before_revision > 0),
    after_revision integer NOT NULL CHECK (after_revision > 0),
    record text NOT NULL CHECK (record IN ('a', 'b')),
    scope uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
    room jsonb CHECK (room IS NULL OR jsonb_typeof(room) = 'object'),
    PRIMARY KEY (review_owner, before_id, after_id, record),
    FOREIGN KEY (review_owner, before_id) REFERENCES ci.reviewed_spatial_visits(user_id, visit_id) ON DELETE CASCADE,
    FOREIGN KEY (review_owner, after_id) REFERENCES ci.reviewed_spatial_visits(user_id, visit_id) ON DELETE CASCADE,
    CHECK (before_id <> after_id)
);
CREATE INDEX spatial_rooms_by_after ON ci.spatial_rooms (review_owner, after_id);

-- A withdrawal retains a tombstone in reviewed_spatial_visits. Discard
-- both records' derived data and their opaque device namespaces atomically.
CREATE FUNCTION ci.drop_changed_spatial_rooms() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM ci.spatial_rooms
    WHERE review_owner = OLD.user_id AND (before_id = OLD.visit_id OR after_id = OLD.visit_id);
    RETURN NULL;
END;
$$;

CREATE TRIGGER drop_changed_spatial_rooms
AFTER UPDATE ON ci.reviewed_spatial_visits
FOR EACH ROW WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot OR OLD.revision <> NEW.revision)
EXECUTE FUNCTION ci.drop_changed_spatial_rooms();

-- A plan can be replaced independently, even by a previous API version.
-- Invalidate only its own derived coordinates. Bump the version of an empty
-- room too, so a pending first placement onto the old plan cannot commit.
-- A separately reconstructed mesh is independent of the sketch.
CREATE FUNCTION ci.drop_replaced_plan_anchors() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE ci.spatial_rooms
       SET room = NULL, version = version + 1
     WHERE review_owner = COALESCE(NEW.review_owner, OLD.review_owner)
       AND before_id = COALESCE(NEW.before_id, OLD.before_id)
       AND after_id = COALESCE(NEW.after_id, OLD.after_id)
       AND (room IS NULL OR room->'mesh' = 'null'::jsonb)
       AND ((record = 'a' AND OLD.plans->0 IS DISTINCT FROM NEW.plans->0)
         OR (record = 'b' AND OLD.plans->1 IS DISTINCT FROM NEW.plans->1));
    RETURN NULL;
END;
$$;

CREATE TRIGGER drop_replaced_plan_anchors
AFTER INSERT OR UPDATE OF plans OR DELETE ON ci.spatial_dialogues
FOR EACH ROW EXECUTE FUNCTION ci.drop_replaced_plan_anchors();

-- migrate:down

DROP TRIGGER drop_replaced_plan_anchors ON ci.spatial_dialogues;
DROP FUNCTION ci.drop_replaced_plan_anchors();
DROP TRIGGER drop_changed_spatial_rooms ON ci.reviewed_spatial_visits;
DROP FUNCTION ci.drop_changed_spatial_rooms();
DROP TABLE ci.spatial_rooms;
