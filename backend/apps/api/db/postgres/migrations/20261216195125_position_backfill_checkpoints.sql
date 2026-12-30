-- migrate:up

-- One ephemeral keyset per interrupted sweep. NULL scope is the appliance
-- sweep. The key is ci.position's order, including its timestamp precision.
-- No location, cell, address or event payload belongs in this table.
CREATE TABLE ci_search.position_backfill_checkpoints (
    scope_owner uuid REFERENCES ci.users(id) ON DELETE CASCADE,
    after_time  timestamptz NOT NULL,
    after_owner uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    through_time timestamptz NOT NULL,
    UNIQUE NULLS NOT DISTINCT (scope_owner),
    CHECK (scope_owner IS NULL OR scope_owner = after_owner),
    CHECK (after_time <= through_time)
);

-- migrate:down

DROP TABLE ci_search.position_backfill_checkpoints;
