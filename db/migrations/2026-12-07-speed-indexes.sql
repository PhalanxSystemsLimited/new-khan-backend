-- Speed indexes (7 December 2026).
--
-- Lookups that would read a whole growing table once there are months of trips, tickets and payments.
-- Each index below serves one of the screens named next to it. Nothing else changes: no table, column or data.
--
-- Safe to run more than once (IF NOT EXISTS). The tables are small today, so each index takes a moment.

-- Tickets of one trip, any status (trip manifest, conductor screen, vouchers, terminals report).
-- The only trip index before was for active seats (held/reserved/confirmed/boarded).
CREATE INDEX IF NOT EXISTS tickets_trip_idx ON tickets (trip_id);

-- Trips of one day, any route (counter departures, terminals report).
CREATE INDEX IF NOT EXISTS trips_departure_idx ON trips (departure_at);

-- Bookings made by a counter officer or agent (their "my bookings" list).
CREATE INDEX IF NOT EXISTS bookings_agent_idx ON bookings (booked_by_agent_id, created_at DESC) WHERE booked_by_agent_id IS NOT NULL;

-- Terminals report: the day's money, cancellations, load slips and parcels.
CREATE INDEX IF NOT EXISTS payments_paid_idx ON payments (paid_at);
CREATE INDEX IF NOT EXISTS bookings_cancelled_idx ON bookings (cancelled_at) WHERE cancelled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS load_slips_created_idx ON load_slips (created_at);
CREATE INDEX IF NOT EXISTS parcels_paid_idx ON parcels (paid_at) WHERE paid_terminal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS parcels_arrived_idx ON parcels (arrived_at) WHERE arrived_at IS NOT NULL;

-- A voucher and the newer voucher that replaced it (conductor screen, voucher pages).
CREATE INDEX IF NOT EXISTS trip_vouchers_replaces_idx ON trip_vouchers (replaces_id) WHERE replaces_id IS NOT NULL;

-- Check: 9 rows, one per index above.
SELECT tablename, indexname
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN ('tickets_trip_idx', 'trips_departure_idx', 'bookings_agent_idx', 'payments_paid_idx',
                    'bookings_cancelled_idx', 'load_slips_created_idx', 'parcels_paid_idx', 'parcels_arrived_idx',
                    'trip_vouchers_replaces_idx')
ORDER BY tablename, indexname;
