-- migrate:up

-- Single-item approvals must not become general history, even on older
-- API replicas. Keep only the reviewed item, never the whole source visit.
CREATE TABLE ci.spatial_activity_sources (
    activity_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    visit_id text NOT NULL CHECK (visit_id ~ '^[0-9a-f]{32}$'),
    revision integer NOT NULL CHECK (revision > 0),
    simulated boolean,
    snapshot jsonb,
    PRIMARY KEY (activity_owner, visit_id),
    CHECK (snapshot IS NULL OR (jsonb_array_length(snapshot->'objects') = 1
        AND snapshot->>'visitId' = visit_id AND snapshot->>'revision' = revision::text))
);

-- A delayed create retry must never recreate a task after its deletion.
-- The receipt keeps no text, source IDs, grant, reminder or task identifier.
-- The owner column names also keep older archive discovery out of these tables.
CREATE TABLE ci.spatial_activity_receipts (
    id uuid PRIMARY KEY,
    activity_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    fingerprint text NOT NULL,
    UNIQUE (activity_owner, id)
);

-- Plan owns the task title, completion and due time. Demo records are kept
-- outside Plan entirely, so they cannot train a classifier or trigger a reminder.
CREATE TABLE ci.spatial_activities (
    id uuid PRIMARY KEY,
    activity_owner uuid NOT NULL,
    FOREIGN KEY (activity_owner, id) REFERENCES ci.spatial_activity_receipts(activity_owner, id) ON DELETE CASCADE,
    task_id uuid UNIQUE REFERENCES ci.tasks(id) ON DELETE CASCADE,
    reminder_id uuid UNIQUE REFERENCES ci.reminders(id) ON DELETE SET NULL,
    simulated boolean,
    demo_title text,
    demo_done boolean NOT NULL DEFAULT false,
    project text,
    packed boolean NOT NULL DEFAULT false,
    repeat_days integer CHECK (repeat_days BETWEEN 1 AND 365),
    single_item boolean NOT NULL DEFAULT false,
    visit_id text,
    visit_revision integer CHECK (visit_revision > 0),
    object_id text,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    last_request text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(visit_id, visit_revision, object_id) IN (0, 3)),
    CHECK ((simulated IS NOT TRUE AND task_id IS NOT NULL AND demo_title IS NULL AND NOT demo_done)
        OR (simulated IS TRUE AND task_id IS NULL AND demo_title IS NOT NULL AND reminder_id IS NULL AND repeat_days IS NULL))
);

CREATE TABLE ci.spatial_activity_shares (
    activity_id uuid NOT NULL REFERENCES ci.spatial_activities(id) ON DELETE CASCADE,
    recipient_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (activity_id, recipient_id)
);
CREATE INDEX spatial_activity_shares_recipient ON ci.spatial_activity_shares(recipient_id, expires_at);

-- Respect edits through the existing Plan surface. A changed title cannot
-- silently expand a grant. A date change in Plan cannot opt into a suggestion.
CREATE FUNCTION ci.sync_spatial_activity_task() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    activity ci.spatial_activities%ROWTYPE;
    cancel_schedule boolean;
BEGIN
    SELECT * INTO activity FROM ci.spatial_activities WHERE task_id = OLD.id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF OLD.title IS DISTINCT FROM NEW.title OR OLD.user_id <> NEW.user_id
        OR NEW.status NOT IN ('open','in_progress','done') THEN
        DELETE FROM ci.spatial_activity_shares WHERE activity_id = activity.id;
    END IF;
    cancel_schedule := OLD.due_at IS DISTINCT FROM NEW.due_at
        OR NEW.status NOT IN ('open','in_progress') OR OLD.user_id <> NEW.user_id;
    IF cancel_schedule THEN
        UPDATE ci.reminders SET status = 'cancelled'
         WHERE id = activity.reminder_id AND task_id = OLD.id AND user_id = OLD.user_id;
    END IF;
    UPDATE ci.spatial_activities SET version = version + 1, last_request = NULL,
        reminder_id = CASE WHEN cancel_schedule THEN NULL ELSE reminder_id END,
        repeat_days = CASE WHEN cancel_schedule THEN NULL ELSE repeat_days END
    WHERE id = activity.id;
    RETURN NULL;
END;
$$;
CREATE TRIGGER sync_spatial_activity_task
AFTER UPDATE OF title, due_at, status, user_id ON ci.tasks
FOR EACH ROW WHEN (OLD.title IS DISTINCT FROM NEW.title OR OLD.due_at IS DISTINCT FROM NEW.due_at
    OR OLD.status <> NEW.status OR OLD.user_id <> NEW.user_id)
EXECUTE FUNCTION ci.sync_spatial_activity_task();

-- migrate:down

DROP TRIGGER sync_spatial_activity_task ON ci.tasks;
DROP FUNCTION ci.sync_spatial_activity_task();
DROP TABLE ci.spatial_activity_shares;
DROP TABLE ci.spatial_activities;
DROP TABLE ci.spatial_activity_receipts;
DROP TABLE ci.spatial_activity_sources;
