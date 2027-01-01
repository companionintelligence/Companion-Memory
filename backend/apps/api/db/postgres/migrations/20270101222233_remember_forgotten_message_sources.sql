-- migrate:up

-- Match the owner and the exact provider identity used by
-- communications_source_identity_uniq. Raw source IDs may contain addresses.
CREATE TABLE ci.forgotten_communication_sources (
    owner_user_id UUID NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
    source_digest TEXT NOT NULL CHECK (length(source_digest) = 64),
    forgotten_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_user_id, source_digest)
);

COMMENT ON TABLE ci.forgotten_communication_sources IS
  'Owner-scoped digests of explicit memory.forget communication deletions. Ordinary removals do not add entries.';

-- migrate:down

DROP TABLE ci.forgotten_communication_sources;
