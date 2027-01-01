-- migrate:up

-- A private proposal is never a visit, task, share or source of observed facts.
-- The only relationship is to the account. Keep this outside archive discovery.
CREATE TABLE ci.spatial_twins (
    twin_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    source_key text NOT NULL CHECK (source_key ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (twin_owner, source_key),
    id uuid UNIQUE DEFAULT gen_random_uuid(),
    version integer DEFAULT 1 CHECK (version > 0),
    observed jsonb CHECK (jsonb_typeof(observed) = 'object'),
    inferred jsonb CHECK (jsonb_typeof(inferred) = 'object'),
    proposed jsonb CHECK (jsonb_typeof(proposed) = 'object'),
    updated_at timestamptz DEFAULT now(),
    -- Deletion leaves only the owner's scoped digest to block delayed saves.
    CHECK (num_nonnulls(id, version, observed, inferred, proposed, updated_at) IN (0, 6))
);

-- migrate:down

DROP TABLE ci.spatial_twins;
