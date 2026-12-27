-- migrate:up

-- One current, explicitly published snapshot per visit. Withdrawing a visit
-- removes the time and payload. Retain the opaque key and revision so an
-- offline retry can never recreate it. Account erasure removes even that key.
CREATE TABLE ci.reviewed_spatial_visits (
    user_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    visit_id text NOT NULL CHECK (visit_id ~ '^[0-9a-f]{32}$'),
    revision integer NOT NULL CHECK (revision > 0),
    observed_at timestamptz,
    snapshot jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, visit_id),
    CHECK ((snapshot IS NULL) = (observed_at IS NULL)),
    CHECK (snapshot IS NULL OR (jsonb_typeof(snapshot) = 'object'
        AND snapshot ?& ARRAY['visitId', 'revision', 'observedAt']
        AND snapshot->>'visitId' = visit_id
        AND snapshot->>'revision' = revision::text))
);

CREATE INDEX reviewed_spatial_visits_by_time
    ON ci.reviewed_spatial_visits (user_id, observed_at DESC, visit_id DESC)
    WHERE snapshot IS NOT NULL;

-- migrate:down

DROP TABLE ci.reviewed_spatial_visits;
