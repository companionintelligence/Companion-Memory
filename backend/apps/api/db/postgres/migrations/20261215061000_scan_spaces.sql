-- migrate:up
-- Scan is an editor. Memory owns publication order, access and retention.
CREATE TABLE ci.scan_spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
  source_id text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  UNIQUE (user_id,source_id)
);
CREATE TABLE ci.scan_space_versions (
  space_id uuid NOT NULL REFERENCES ci.scan_spaces(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  digest text NOT NULL,
  snapshot jsonb NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id,revision)
);
CREATE TABLE ci.scan_space_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES ci.scan_spaces(id) ON DELETE CASCADE,
  recipient_id uuid REFERENCES ci.users(id) ON DELETE CASCADE,
  peer_id uuid REFERENCES ci.peer_links(id) ON DELETE CASCADE,
  peer_subject text,
  purpose text NOT NULL CHECK (purpose IN ('person','agent','compass','peer')),
  scope text NOT NULL CHECK (scope IN ('facts','spatial')),
  label text NOT NULL,
  secret_hash text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_read_at timestamptz,
  CHECK ((purpose = 'person') = (recipient_id IS NOT NULL)),
  CHECK ((purpose = 'peer') = (peer_id IS NOT NULL)),
  CHECK ((purpose = 'peer') = (peer_subject IS NOT NULL)),
  CHECK ((purpose IN ('compass','agent')) = (secret_hash IS NOT NULL)),
  CHECK (purpose <> 'compass' OR scope = 'spatial')
);
CREATE INDEX scan_space_grants_owner ON ci.scan_space_grants(space_id,created_at DESC);
CREATE INDEX scan_space_grants_peer ON ci.scan_space_grants(peer_id,space_id) WHERE revoked_at IS NULL;
CREATE INDEX scan_space_grants_person ON ci.scan_space_grants(recipient_id,space_id) WHERE revoked_at IS NULL;

-- migrate:down
DROP TABLE ci.scan_space_grants;
DROP TABLE ci.scan_space_versions;
DROP TABLE ci.scan_spaces;
