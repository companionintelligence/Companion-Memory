-- migrate:up
-- Give the dead letters that pg-boss failed itself their message as plain text.
--
-- pg-boss writes the failures it decides on its own, a job that outran its
-- expiry or whose heartbeat stopped, as `{"value": {"message": "..."}}`. The
-- dead-letter reaper read only a top-level `message`, so it stored the whole
-- object as text. Dead letters showed `{"value": {"message": "job
-- heartbeat timeout"}}` as the cause. The reaper reads `value.message` from
-- this release on. This rewrites the letters it already stored that way.
--
-- Only rows whose `error` is a JSON object with a non-empty `value.message`
-- change: a reaper-written error is either a message (with its stack) or the
-- JSON text of the failure. Only the JSON kind parses as an object. The
-- CASE keeps the cast behind the IS JSON test, since Postgres may evaluate
-- the parts of a WHERE in any order. Re-running selects nothing.

UPDATE ci.pipeline_dead_letters
   SET error = (error::jsonb) #>> '{value,message}'
 WHERE CASE
         WHEN error IS JSON OBJECT THEN NULLIF((error::jsonb) #>> '{value,message}', '') IS NOT NULL
         ELSE false
       END;

-- migrate:down
-- A no-op: the JSON around the message held nothing else. Putting it back
-- would only bring back the raw text this fixed.
