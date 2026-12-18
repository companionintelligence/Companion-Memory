-- migrate:up
-- Which signatures CI-Portal holds for this Memory, as its callback named them when the Memory was
-- last added (`token_algs`). Portal signs the tokens addressed to the Memory with ML-DSA-65, the
-- post-quantum signature, only when it holds ML-DSA-65 here (Companion Hub's
-- docs/adr/004-post-quantum-login-tokens.md). A Memory updated to accept a signature Portal does not
-- hold for it asks its owner to add it again, which is how Portal hears of it.
--
-- NULL: added before this column, or by a Portal that named none, and so Ed25519 only.
ALTER TABLE ci.portal_registrations ADD COLUMN token_algs text[];

-- Whether Portal has said it signs this Memory's tokens with ML-DSA-65 (its callback's `token_alg`).
-- From then on an Ed25519 token addressed to this registration is refused (ADR 004, decision 4):
-- accepting both protects nothing against someone who can forge Ed25519. Only ever set, never
-- cleared by adding the Memory again; removing the registration is the way back.
ALTER TABLE ci.portal_registrations ADD COLUMN ml_dsa_required boolean NOT NULL DEFAULT false;

-- migrate:down
ALTER TABLE ci.portal_registrations DROP COLUMN ml_dsa_required;
ALTER TABLE ci.portal_registrations DROP COLUMN token_algs;
