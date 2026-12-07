-- Qasba stop points were first named "Stop (no terminal)", which is what the Fares screen, vouchers and trip
-- stops showed. This names each one after its town, e.g. "Kotla (qasba)". Only names change; safe to run again.
-- Run in the Supabase SQL Editor (live), before or after deploying the backend.

UPDATE terminals t
SET name = c.name || ' (qasba)'
FROM cities c
WHERE c.id = t.city_id
  AND t.is_stop_only
  AND t.name IS DISTINCT FROM c.name || ' (qasba)';

-- Check: every qasba stop point and its name.
SELECT c.name AS qasba, t.name AS stop_point_name, t.is_active
FROM terminals t JOIN cities c ON c.id = t.city_id
WHERE t.is_stop_only
ORDER BY c.name;
