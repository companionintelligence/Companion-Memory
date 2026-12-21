-- migrate:up
-- ---------------------------------------------------------------------------
-- Peer key sets (ADR 005 in CI-Hub, docs/adr/005-post-quantum-identity-keys.md).
--
-- A person's peer identity becomes a KEY SET: one Ed25519 key and one
-- ML-DSA-65 key, named ck1:<base64url SHA-256 of both public keys>. Everything
-- it signs carries both signatures, and both are required.
--
-- This is a clean break (decision 4). Nothing pinned under an Ed25519 key alone
-- is carried over:
--
--   * every person's Ed25519 key is retired and its private half dropped; a key
--     set is made the next time they need one;
--   * invites still open are withdrawn, because their codes carry a did:key;
--   * links by did:key or did:keri stay, so their owners can see and end them,
--     but the app no longer answers or sends over them. The links page asks the
--     owner to link again with a new invite code.
-- ---------------------------------------------------------------------------

-- Each person's key set. The seeds (32 bytes each) are stored encrypted as JSON
-- (enc:v1:...), like the Ed25519 private JWK they replace.
ALTER TABLE ci.peer_identity_keys
    ADD COLUMN key_id TEXT,
    ADD COLUMN public_keys JSONB,
    ADD COLUMN private_seeds TEXT;

UPDATE ci.peer_identity_keys
   SET status = 'retired', retired_at = NOW()
 WHERE status = 'active';

-- Nothing signs with an Ed25519-only key again, so its private half goes. The
-- did:key stays on the retired row as a record of the key that was.
ALTER TABLE ci.peer_identity_keys
    DROP COLUMN private_jwk,
    DROP COLUMN public_jwk,
    ALTER COLUMN did_key DROP NOT NULL,
    ADD CONSTRAINT peer_identity_keys_key_id_shape_chk
        CHECK (key_id IS NULL OR key_id ~ '^ck1:[A-Za-z0-9_-]{43}$'),
    -- A row is a key set, or a retired Ed25519 key from before key sets.
    ADD CONSTRAINT peer_identity_keys_kind_chk CHECK (
        (key_id IS NOT NULL AND public_keys IS NOT NULL AND private_seeds IS NOT NULL AND did_key IS NULL)
        OR (key_id IS NULL AND public_keys IS NULL AND private_seeds IS NULL AND did_key IS NOT NULL
            AND status = 'retired')
    );

-- Globally unique, as did_key was: one key set names exactly one person here.
CREATE UNIQUE INDEX peer_identity_keys_key_id_uniq
    ON ci.peer_identity_keys (key_id) WHERE key_id IS NOT NULL;

-- Invites name the inviter's key set. Open ones from before are withdrawn.
ALTER TABLE ci.peer_invites
    ADD COLUMN inviter_key_id TEXT,
    ALTER COLUMN inviter_did_key DROP NOT NULL;

UPDATE ci.peer_invites
   SET revoked_at = NOW()
 WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW();

ALTER TABLE ci.peer_invites
    ADD CONSTRAINT peer_invites_inviter_key_id_shape_chk
        CHECK (inviter_key_id IS NULL OR inviter_key_id ~ '^ck1:[A-Za-z0-9_-]{43}$'),
    ADD CONSTRAINT peer_invites_inviter_chk CHECK ((inviter_key_id IS NULL) <> (inviter_did_key IS NULL));

-- A ck1 link records the two public keys its subject names, which hashed to
-- that subject when the link was made. No other link records a key set.
ALTER TABLE ci.peer_links
    ADD COLUMN peer_key_set JSONB,
    ADD CONSTRAINT peer_links_key_set_chk
        CHECK ((peer_issuer IS NOT DISTINCT FROM 'ck1') = (peer_key_set IS NOT NULL)),
    ADD CONSTRAINT peer_links_key_set_subject_chk
        CHECK (peer_issuer IS DISTINCT FROM 'ck1' OR peer_subject ~ '^ck1:[A-Za-z0-9_-]{43}$');

COMMENT ON COLUMN ci.peer_links.peer_key_set IS
    'For a ck1 link: {ed25519, mlDsa65}, the base64url public keys that hash to peer_subject. Null otherwise.';

-- migrate:down

ALTER TABLE ci.peer_links
    DROP CONSTRAINT IF EXISTS peer_links_key_set_subject_chk,
    DROP CONSTRAINT IF EXISTS peer_links_key_set_chk,
    DROP COLUMN IF EXISTS peer_key_set;

-- Invites made for a key set cannot be represented without one.
DELETE FROM ci.peer_invites WHERE inviter_did_key IS NULL;

ALTER TABLE ci.peer_invites
    DROP CONSTRAINT IF EXISTS peer_invites_inviter_chk,
    DROP CONSTRAINT IF EXISTS peer_invites_inviter_key_id_shape_chk,
    DROP COLUMN IF EXISTS inviter_key_id,
    ALTER COLUMN inviter_did_key SET NOT NULL;

-- Neither a key set nor a key whose private half was dropped can be put back
-- in the old shape, so every row goes; the old code makes a fresh key on first
-- use.
DELETE FROM ci.peer_identity_keys;

DROP INDEX IF EXISTS ci.peer_identity_keys_key_id_uniq;

ALTER TABLE ci.peer_identity_keys
    DROP CONSTRAINT IF EXISTS peer_identity_keys_kind_chk,
    DROP CONSTRAINT IF EXISTS peer_identity_keys_key_id_shape_chk,
    DROP COLUMN IF EXISTS private_seeds,
    DROP COLUMN IF EXISTS public_keys,
    DROP COLUMN IF EXISTS key_id,
    ADD COLUMN public_jwk JSONB NOT NULL,
    ADD COLUMN private_jwk TEXT NOT NULL,
    ALTER COLUMN did_key SET NOT NULL;
