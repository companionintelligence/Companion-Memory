-- migrate:up

-- A NULL checkpoint is a versioned erasure. Keep its revision so an old
-- headset cannot silently recreate deleted conversations on reconnect.
CREATE TABLE ci.lantern_quay_checkpoints (
    user_id uuid PRIMARY KEY REFERENCES ci.users(id) ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    checkpoint jsonb CHECK (jsonb_typeof(checkpoint) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- A browser receives the random grant once. Its digest never authorizes
-- access elsewhere in Memory, and ending the issuing session revokes it.
CREATE TABLE ci.lantern_quay_grants (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    session_id uuid NOT NULL REFERENCES ci.sessions(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX lantern_quay_grants_session ON ci.lantern_quay_grants (session_id);

-- migrate:down

DROP TABLE ci.lantern_quay_grants;
DROP TABLE ci.lantern_quay_checkpoints;
