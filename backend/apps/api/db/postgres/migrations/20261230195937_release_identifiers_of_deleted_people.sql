-- migrate:up

-- Free the email addresses, phone numbers and names that people who were deleted
-- in the app still hold (#3917).
--
-- `ci.entity_identifiers` names its owner with no foreign key and is unique over
-- (owner_user_id, kind, value_normalized). `PersonService.remove` deleted the
-- person and left these rows, so nobody else could have the address, and every
-- later message from it was linked to a person who was gone. The delete takes them
-- along from now on (`releaseIdentifiers`). This does the same for the people who
-- were deleted before, and for any other entity that left such rows.
--
-- ## Which rows
--
-- Only those whose entity has no row in `ci.entities` any more, whatever its type
-- and whether it is active or merged. An entity that exists keeps everything.
--
-- ## What it does
--
--   1. Claims a deleted person made about themselves are deleted. Left unresolved,
--      they would wait for a stage that no person has.
--   2. The identifiers are deleted, so the address can be given to somebody else.
--   3. Claims about a message or an event that resolved to the deleted entity
--      resolve to nobody again. Whoever gets the address next is then linked to
--      these messages (`IdentifierArrivalService`).
--
-- The messages themselves are not touched. One that names a deleted sender or
-- recipient keeps the old id until somebody has the address again. By that id
-- `PersonStubBackfillService` knows not to create everybody who was ever deleted
-- again from their old messages.
--
-- ## Idempotency
--
-- A second run finds no identifier or claim of an entity that is gone.

CREATE TEMP TABLE _gone_identifier_holder ON COMMIT DROP AS
SELECT held.entity_id
  FROM (
        SELECT entity_id FROM ci.entity_identifiers
         UNION
        SELECT entity_id FROM ci.identifier_claims WHERE entity_id IS NOT NULL
         UNION
        SELECT subject_id FROM ci.identifier_claims WHERE subject_type = 'person'
       ) held
 WHERE NOT EXISTS (SELECT 1 FROM ci.entities e WHERE e.entity_id = held.entity_id);

ANALYZE _gone_identifier_holder;

DELETE FROM ci.identifier_claims c
 USING _gone_identifier_holder gone
 WHERE c.subject_type = 'person'
   AND c.subject_id = gone.entity_id;

DELETE FROM ci.entity_identifiers i
 USING _gone_identifier_holder gone
 WHERE i.entity_id = gone.entity_id;

-- All of the resolution together (`confidence_iff_resolved`), a person's verdict
-- about it included: that was about somebody who is gone.
UPDATE ci.identifier_claims c
   SET entity_id = NULL,
       confidence = NULL,
       method = NULL,
       disposition = NULL,
       disposed_at = NULL
  FROM _gone_identifier_holder gone
 WHERE c.entity_id = gone.entity_id;

DROP TABLE _gone_identifier_holder;

-- migrate:down
-- No-op: an irreversible data repair. The rows only named people who no longer
-- exist, and putting them back would take the addresses away again.
SELECT 1;
