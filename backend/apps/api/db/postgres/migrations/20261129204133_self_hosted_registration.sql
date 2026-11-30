-- migrate:up
-- A Memory that no Hub installed can add itself to its owner's Companion account. CI-Portal
-- mints a device id for it (`sh-<uuid>`), and from then on a Portal token addressed to
-- `urn:ci:device:<that id>` is accepted here, for the user who added it and nobody else.
-- Rows are per user: two accounts on one Memory can each add the same address, and each
-- gets an id of its own from their Portal account.
CREATE TABLE ci.portal_registrations (
  id uuid PRIMARY KEY DEFAULT gen_uuid_v7(),
  user_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
  device_id text NOT NULL CHECK (device_id ~ '^sh-[0-9a-f-]{36}$'),
  url text NOT NULL,
  portal_origin text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, url),
  UNIQUE (user_id, device_id)
);
-- Asked on every request whose token names a self-hosted id, before the user is known.
CREATE INDEX portal_registrations_device_idx ON ci.portal_registrations(device_id);
COMMENT ON TABLE ci.portal_registrations IS
  'Companion accounts this Memory was added to. A Portal token addressed to device_id is accepted for user_id only.';

-- One round trip to the Portal's confirm page, from "Add to my Companion account" to the
-- callback that answers it. Only the SHA-256 of the state is kept, and the row is deleted
-- by the first callback that presents it.
CREATE TABLE ci.portal_registration_states (
  id uuid PRIMARY KEY DEFAULT gen_uuid_v7(),
  user_id uuid NOT NULL REFERENCES ci.users(id) ON DELETE CASCADE,
  state_hash text NOT NULL UNIQUE,
  url text NOT NULL,
  portal_origin text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX portal_registration_states_user_idx ON ci.portal_registration_states(user_id);

-- migrate:down
DROP TABLE ci.portal_registration_states;
DROP TABLE ci.portal_registrations;
