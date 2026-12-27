-- Aggregate preview only. Invoke psql -X -v owner=<user UUID> -f review-cache.sql.
-- Do not promote or overwrite stored pins from this report. Exact matching of
-- original text and coordinates deliberately undercounts normalized variants.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '250ms';
SET LOCAL jit = off;

-- Appliance shared cache. Older rows have no recorded route.
SELECT coalesce(split_part(components->>'_geocodeScope', ':', 1), 'unknown') AS route,
       CASE WHEN raw_query LIKE 'reverse:%' THEN 'reverse' ELSE 'forward' END AS direction,
       count(*) FILTER (WHERE status = 'OK') AS hits,
       count(*) FILTER (WHERE status = 'OK' AND partial_match) AS partial_hits,
       count(*) FILTER (WHERE status = 'OK' AND partial_match AND location_type = 'ROOFTOP') AS partial_rooftops,
       count(*) FILTER (WHERE status <> 'OK') AS negatives
FROM ci.geocode_cache GROUP BY 1, 2 ORDER BY 1, 2;

-- An event may share a cache answer. Include only the specified owner's events.
WITH partials AS MATERIALIZED (
  SELECT DISTINCT raw_query, lat, lng FROM ci.geocode_cache
   WHERE status = 'OK' AND partial_match AND raw_query NOT LIKE 'reverse:%'
)
SELECT CASE WHEN e.metadata->>'location_source' IN ('geocoded','approximate')
              THEN e.metadata->>'location_source' ELSE 'protected or unknown' END AS ownership,
       count(*) AS events,
       count(*) FILTER (WHERE e.confidence_score > 0.4) AS above_approximate
FROM ci.events e JOIN partials c ON c.raw_query = e.location_name
  AND ST_Y(e.location_coordinates::geometry) = c.lat
  AND ST_X(e.location_coordinates::geometry) = c.lng
WHERE e.user_id = :'owner'::uuid AND e.is_deleted IS NOT TRUE
GROUP BY 1 ORDER BY 1;
ROLLBACK;
