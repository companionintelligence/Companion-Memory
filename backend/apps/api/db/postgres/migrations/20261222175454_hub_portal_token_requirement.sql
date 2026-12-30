-- migrate:up
-- Whether CI-Portal signs the tokens addressed to this Memory's Hub with ML-DSA-65, as the Hub last
-- said (POST /connect/portal-token-requirement, at each of the Hub's check-ins with the Portal). While
-- it does, an Ed25519 token addressed here is refused, whoever it names (Companion Hub's
-- docs/adr/004-post-quantum-login-tokens.md, decision 4): accepting both protects nothing against
-- someone who can forge Ed25519, and one such token mints a permanent key.
--
-- Kept here so a restart does not take Ed25519 again until the next check-in. At most one row; none
-- until a Hub has said, and none ever on a Memory no Hub installed, whose own registrations carry
-- this (`ci.portal_registrations.ml_dsa_required`).
CREATE TABLE ci.hub_portal_token_requirement (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ml_dsa_required boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE ci.hub_portal_token_requirement IS
  'One row: whether this Memory''s Hub says Portal tokens addressed here must be signed ML-DSA-65.';

-- migrate:down
DROP TABLE ci.hub_portal_token_requirement;
