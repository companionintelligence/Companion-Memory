-- migrate:up

-- Make the owner the caller of the calls they made, on calls that were imported
-- from an SMS Backup & Restore file or from Google Voice (part of #3295).
--
-- Both importers wrote the other person of every call under `Contact`, which the
-- push reads as the sender. A call the owner made was therefore stored as from
-- the person they called, and with no recipient. `enrich.person_link` then linked
-- that person as its sender, and `promote.edge_communication` drew their
-- `communication.sent` edge to it. Each importer writes such a call like a sent
-- text of its own now: SMS Backup & Restore from 'Me' to the contact, Google Voice
-- to the contact and without a sender. This does the same for the stored ones.
--
-- ## Which calls
--
-- An `outbound` call of those sources that names somebody other than 'Me' as the
-- sender, and no recipient. The importers never wrote a recipient, so a call that
-- has one is right already.
--
-- ## What it does
--
--   1. The contact moves from the sender to the recipients: the name in
--      `participants_metadata` and `metadata`, and the person who was linked. The
--      sender is the owner's own Person, or nobody where the account has none, as
--      at import.
--   2. Every `communication.sent` edge to the call from anybody but the owner is
--      deleted. Matched on the rule that wrote it, so an edge a person or another
--      rule wrote stays.
--   3. The claims about the sender become claims about a recipient, with the
--      verdict a person gave them, if any.
--   4. The ledger rows of the two stages are deleted, so that both decide the call
--      again and draw the edges it should have.
--   5. The phones' copy goes back to `MobileSearchDocumentDetailCron`
--      (`detail_version = 0`), which rebuilds it from the row.
--
-- ## Idempotency
--
-- A repaired call names a recipient, so a second run finds none.

CREATE TEMP TABLE _outgoing_call ON COMMIT DROP AS
SELECT c.id,
       c.user_id,
       u.entity_id AS self_id,
       NULLIF(c.from_entity_id, u.entity_id) AS contact_id,
       c.participants_metadata ->> 'from' AS contact,
       CASE WHEN c.source_system = 'sms_backup_restore' THEN 'Me' END AS sender
  FROM ci.communications c
  JOIN ci.users u ON u.id = c.user_id
 WHERE c.source_system IN ('sms_backup_restore', 'google_voice')
   AND c.communication_type = 'call'
   AND c.direction = 'outbound'
   AND c.participants_metadata ->> 'from' <> 'Me'
   AND NOT c.participants_metadata ? 'to';

ANALYZE _outgoing_call;

UPDATE ci.communications c
   SET participants_metadata = (c.participants_metadata - 'from')
                               || jsonb_strip_nulls(jsonb_build_object('from', m.sender))
                               || jsonb_build_object('to', jsonb_build_array(m.contact)),
       -- A call from before `metadata` was kept has none to correct.
       metadata = CASE
                    WHEN c.metadata ? 'Contact'
                      THEN (c.metadata - 'Contact')
                           || jsonb_strip_nulls(jsonb_build_object('Sender', m.sender))
                           || jsonb_build_object('To', jsonb_build_array(m.contact))
                    ELSE c.metadata
                  END,
       from_entity_id = m.self_id,
       to_entity_ids = CASE
                         WHEN m.contact_id IS NULL THEN c.to_entity_ids
                         ELSE ARRAY[m.contact_id]
                       END
  FROM _outgoing_call m
 WHERE c.id = m.id;

DELETE FROM ci.relationships r
 USING _outgoing_call m
 WHERE r.owner_user_id = m.user_id
   AND r.to_entity_id = m.id
   AND r.from_entity_id IS DISTINCT FROM m.self_id
   AND r.properties ->> 'rule' = 'communication.sent';

UPDATE ci.identifier_claims cl
   SET role = 'to'
  FROM _outgoing_call m
 WHERE cl.owner_user_id = m.user_id
   AND cl.subject_type = 'communication'
   AND cl.subject_id = m.id
   AND cl.role = 'from'
   AND NOT EXISTS (SELECT 1
                     FROM ci.identifier_claims t
                    WHERE t.owner_user_id = cl.owner_user_id
                      AND t.subject_type = cl.subject_type
                      AND t.subject_id = cl.subject_id
                      AND t.role = 'to'
                      AND t.kind = cl.kind
                      AND t.value_normalized = cl.value_normalized);

DELETE FROM ci.pipeline_state ps
 USING _outgoing_call m
 WHERE ps.entity_type = 'communication'
   AND ps.entity_id = m.id
   AND ps.stage IN ('enrich.person_link', 'promote.edge_communication');

UPDATE ci_search.mobile_search_documents d
   SET detail_version = 0
  FROM _outgoing_call m
 WHERE d.entity_type = 'communication'
   AND d.entity_id = m.id;

DROP TABLE _outgoing_call;

-- migrate:down
-- No-op: an irreversible data repair. Putting the contact back as the sender would
-- restore the false caller this removes.
SELECT 1;
