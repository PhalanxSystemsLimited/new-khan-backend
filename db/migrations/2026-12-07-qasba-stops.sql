-- Qasba stops and "got off" (7 December 2026).
--
-- The New Khan team asked for qasbas: small towns between two terminals where the bus stops briefly to drop
-- passengers. There is no terminal there (no counter, no voucher), but tickets can be sold TO it and the conductor
-- can pick road passengers up there.
--
--  1. terminals.is_stop_only: a qasba is a city with one hidden "stop point" (a terminal row with this flag), so
--     routes, fares, bookings and vouchers work unchanged. Every existing terminal gets FALSE: nothing changes.
--  2. ticket status 'dropped_off' ("got off"): the conductor marks a passenger who got off at a qasba (at their
--     destination or earlier, their choice). The seat is then free for road passengers and the terminals ahead.
--     The fare stays paid (no refund).
--  3. tickets.dropped_at / dropped_stop_id: when and at which qasba they got off.
--
-- Safe to run more than once. Run it in the Supabase SQL Editor BEFORE deploying the code that uses it.

ALTER TABLE terminals ADD COLUMN IF NOT EXISTS is_stop_only BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS dropped_at TIMESTAMPTZ;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS dropped_stop_id INT REFERENCES route_stops(id) ON DELETE SET NULL;

-- A new value of the ticket status list. (It is not used in this file, so it may run in the same go as the rest.)
ALTER TYPE ticket_status ADD VALUE IF NOT EXISTS 'dropped_off';

-- Check: the three columns and the new status are there.
SELECT
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'terminals' AND column_name = 'is_stop_only') AS terminals_is_stop_only,
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'tickets' AND column_name IN ('dropped_at', 'dropped_stop_id')) AS tickets_dropped_columns,
  (SELECT count(*) FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'ticket_status' AND e.enumlabel = 'dropped_off') AS status_dropped_off;
