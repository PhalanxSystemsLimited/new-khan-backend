-- Bus ownership instead of fleet numbers (7 December 2026).
--
-- The New Khan team does not use fleet numbers. They want to mark each bus as owned by New Khan or commissioned
-- (run on commission). Until now some buses had "COMMISSION" typed into the fleet number for this.
--
--  1. buses.ownership: 'owned' or 'commissioned'. Every bus starts as 'owned'.
--  2. Buses whose fleet number starts with "COMMIS" (COMMISSION, COMMISION) become 'commissioned'.
--  3. Fleet numbers are cleared, so old values stop showing next to bus numbers on vouchers and reports.
--     The column itself stays: screens show the registration number wherever there is no fleet number.
--
-- Safe to run more than once. Run it in the Supabase SQL Editor BEFORE deploying the code that uses it.

ALTER TABLE buses ADD COLUMN IF NOT EXISTS ownership VARCHAR(12) NOT NULL DEFAULT 'owned'
    CONSTRAINT buses_ownership_ck CHECK (ownership IN ('owned', 'commissioned'));

UPDATE buses SET ownership = 'commissioned' WHERE fleet_no ILIKE 'COMMIS%';

UPDATE buses SET fleet_no = NULL WHERE fleet_no IS NOT NULL;

-- Check: every bus with its ownership; the fleet number column should be empty everywhere.
SELECT registration_no, ownership, fleet_no, is_active FROM buses ORDER BY id;
