-- =====================================================================================================================
-- CLEAR TEST DATA (3 December 2026) — run by hand in the Supabase SQL Editor. NOT a migration.
--
-- Empties everything made while testing, and the setup that is entered again for the real start:
--   activity : bookings, tickets, payments, refunds, refund codes, reviews, trips (and boarding), terminal vouchers,
--              report vouchers, round trip reports (legs, fuel, off-route lines, scans, share links), extra load
--              slips, parcels (and their history), cargo lists, day plans, SMS records, notifications, Activity log
--   setup    : buses (seat layouts stay), fares, schedules, promo codes,
--              cities and terminals, and what belongs to them: routes and their stops, off-route amounts set for a
--              route, terminal deduction amounts, cargo rates
--   numbers  : ticket, voucher, load-slip, parcel and cargo-list numbers start again from the beginning; new cities,
--              terminals and routes get ids from 1 again
-- KEEPS: off-route expense names with their global default amounts, on-route & online-platform lists (Adda, TMA,
-- Bookme...), seat layouts, refund rules, cargo settings, website content, departments / designations / licence lists,
-- employees (and their driver / conductor records), and every sign-in account. Accounts and staff entries lose their
-- terminal (there are none left): set each counter / cargo account's terminal again under Users & staff.
--
-- SAFE BY DESIGN
--   * The deleting is one statement (the DO block): if anything fails, NOTHING is deleted.
--   * Activity tables are named one by one (TRUNCATE without CASCADE); the rest is deleted in order, so the database
--     itself refuses if anything not on this list still points at a row being removed.
--   * It does nothing until the confirmation line below is changed.
--   * The last result lists every table with its row count before and after; kept tables are checked to be unchanged.
--
-- BEFORE RUNNING IT ON LIVE: make a copy of the data (the Free plan has no backups to restore).
-- =====================================================================================================================

-- >>> STEP 1: replace NO with  YES I HAVE A BACKUP  on the next line, then run the whole file. <<<
SELECT set_config('nk.clear_confirm', 'NO', false);

DROP TABLE IF EXISTS pg_temp.nk_counts;
CREATE TEMP TABLE nk_counts (tbl TEXT PRIMARY KEY, what TEXT NOT NULL, rows_before BIGINT, rows_after BIGINT);

-- what: EMPTIED (all rows go), PART (only the rows tied to routes go), KEPT (checked to be unchanged).
INSERT INTO nk_counts (tbl, what) VALUES
  ('bookings', 'EMPTIED'), ('tickets', 'EMPTIED'), ('payments', 'EMPTIED'), ('refunds', 'EMPTIED'),
  ('refund_codes', 'EMPTIED'), ('reviews', 'EMPTIED'), ('notifications', 'EMPTIED'), ('sms_messages', 'EMPTIED'),
  ('trips', 'EMPTIED'), ('trip_vouchers', 'EMPTIED'), ('trip_voucher_lines', 'EMPTIED'),
  ('trip_voucher_deductions', 'EMPTIED'), ('trip_voucher_passengers', 'EMPTIED'),
  ('round_trips', 'EMPTIED'), ('round_trip_legs', 'EMPTIED'), ('round_trip_fuel_entries', 'EMPTIED'),
  ('round_trip_offroute_lines', 'EMPTIED'), ('terminal_vouchers', 'EMPTIED'), ('voucher_onroute_lines', 'EMPTIED'),
  ('voucher_online_sales', 'EMPTIED'), ('report_tokens', 'EMPTIED'), ('report_scans', 'EMPTIED'),
  ('load_slips', 'EMPTIED'), ('parcels', 'EMPTIED'), ('parcel_events', 'EMPTIED'), ('cargo_lists', 'EMPTIED'),
  ('day_plans', 'EMPTIED'), ('audit_logs', 'EMPTIED'),
  ('buses', 'EMPTIED'), ('fares', 'EMPTIED'), ('schedules', 'EMPTIED'), ('promo_codes', 'EMPTIED'),
  -- emptied in the second part (deleted in order, after the activity above)
  ('route_stops', 'EMPTIED'), ('routes', 'EMPTIED'), ('terminal_deductions', 'EMPTIED'), ('cargo_rates', 'EMPTIED'),
  ('terminals', 'EMPTIED'), ('cities', 'EMPTIED'),
  -- only the route amounts go; the global default of each expense stays
  ('offroute_defaults', 'PART'),
  -- kept (counted only, to show they are untouched)
  ('offroute_categories', 'KEPT'), ('onroute_categories', 'KEPT'), ('online_platforms', 'KEPT'),
  ('seat_layouts', 'KEPT'), ('layout_seats', 'KEPT'), ('cancellation_policies', 'KEPT'), ('cargo_settings', 'KEPT'),
  ('site_content', 'KEPT'), ('departments', 'KEPT'), ('designations', 'KEPT'), ('licence_types', 'KEPT'),
  ('licence_authorities', 'KEPT'), ('employees', 'KEPT'), ('drivers', 'KEPT'), ('conductors', 'KEPT'),
  ('staff_directory', 'KEPT'), ('users', 'KEPT');

DO $$
DECLARE
  r RECORD;
  n BIGINT;
  to_clear TEXT;
  second_part CONSTANT TEXT[] := ARRAY['route_stops', 'routes', 'terminal_deductions', 'cargo_rates', 'terminals', 'cities'];
BEGIN
  IF current_setting('nk.clear_confirm', true) IS DISTINCT FROM 'YES I HAVE A BACKUP' THEN
    RAISE EXCEPTION 'Not run: change NO to  YES I HAVE A BACKUP  on the STEP 1 line first. Nothing was deleted.';
  END IF;

  -- Count before (tables that do not exist on this database are left out).
  FOR r IN SELECT tbl FROM nk_counts LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      DELETE FROM nk_counts WHERE tbl = r.tbl;
    ELSE
      EXECUTE format('SELECT count(*) FROM public.%I', r.tbl) INTO n;
      UPDATE nk_counts SET rows_before = n WHERE tbl = r.tbl;
    END IF;
  END LOOP;

  -- Part 1: the activity, buses, fares, schedules and promo codes, emptied together. No CASCADE: a table not on the
  -- list that still pointed at one of them would stop it here.
  SELECT string_agg(format('public.%I', tbl), ', ') INTO to_clear
  FROM nk_counts WHERE what = 'EMPTIED' AND tbl <> ALL (second_part);
  EXECUTE 'TRUNCATE ' || to_clear || ' RESTART IDENTITY';

  -- Part 2: cities and terminals and what belongs to them, deleted in order.
  UPDATE public.users SET terminal_id = NULL WHERE terminal_id IS NOT NULL;           -- accounts stay, without a terminal
  IF to_regclass('public.staff_directory') IS NOT NULL THEN
    UPDATE public.staff_directory SET terminal_id = NULL WHERE terminal_id IS NOT NULL;
  END IF;
  IF to_regclass('public.offroute_defaults') IS NOT NULL THEN
    DELETE FROM public.offroute_defaults WHERE route_id IS NOT NULL;                   -- the route amounts only
  END IF;
  DELETE FROM public.route_stops;
  DELETE FROM public.routes;
  IF to_regclass('public.terminal_deductions') IS NOT NULL THEN DELETE FROM public.terminal_deductions; END IF;
  IF to_regclass('public.cargo_rates') IS NOT NULL THEN DELETE FROM public.cargo_rates; END IF;
  DELETE FROM public.terminals;
  DELETE FROM public.cities;
  -- New cities, terminals and routes are numbered from 1 again.
  FOR r IN SELECT unnest(second_part) AS tbl LOOP
    IF to_regclass('public.' || r.tbl) IS NOT NULL AND pg_get_serial_sequence('public.' || r.tbl, 'id') IS NOT NULL THEN
      PERFORM setval(pg_get_serial_sequence('public.' || r.tbl, 'id'), 1, false);
    END IF;
  END LOOP;

  -- Numbers start again from the beginning.
  IF to_regclass('public.ticket_no_seq') IS NOT NULL THEN EXECUTE 'ALTER SEQUENCE public.ticket_no_seq RESTART WITH 1'; END IF;
  IF to_regclass('public.voucher_counter') IS NOT NULL THEN UPDATE public.voucher_counter SET last_no = 1000000000 WHERE id = 1; END IF;
  IF to_regclass('public.load_slip_counter') IS NOT NULL THEN UPDATE public.load_slip_counter SET last_no = 0 WHERE id = 1; END IF;
  IF to_regclass('public.cargo_counter') IS NOT NULL THEN UPDATE public.cargo_counter SET last_parcel_no = 0, last_list_no = 0 WHERE id = 1; END IF;

  -- Count after.
  FOR r IN SELECT tbl FROM nk_counts LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', r.tbl) INTO n;
    UPDATE nk_counts SET rows_after = n WHERE tbl = r.tbl;
  END LOOP;

  -- Last checks inside the same statement: emptied tables are empty, kept tables have exactly the rows they had,
  -- and only route amounts left the off-route settings.
  IF EXISTS (SELECT 1 FROM nk_counts WHERE what = 'EMPTIED' AND rows_after <> 0) THEN
    RAISE EXCEPTION 'A table was not emptied. Nothing was deleted.';
  END IF;
  IF EXISTS (SELECT 1 FROM nk_counts WHERE what = 'KEPT' AND rows_after IS DISTINCT FROM rows_before) THEN
    RAISE EXCEPTION 'A kept table changed. Nothing was deleted.';
  END IF;
  IF to_regclass('public.offroute_defaults') IS NOT NULL AND EXISTS (SELECT 1 FROM public.offroute_defaults WHERE route_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Off-route route amounts were left. Nothing was deleted.';
  END IF;
END $$;

-- The result: what was emptied (rows before -> 0), partly emptied, and kept (same count before and after).
SELECT what, tbl AS "table", rows_before, rows_after
FROM nk_counts ORDER BY CASE what WHEN 'EMPTIED' THEN 1 WHEN 'PART' THEN 2 ELSE 3 END, tbl;
