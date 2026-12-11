-- Expire unpaid holds without making reservations wait for each other (11 December 2026).
--
-- Every new reservation first expires holds whose time is up (so their seats are free again). Before, when two
-- reservations ran at the same moment, even on different buses, the second one waited until the first had
-- finished, because both tried to expire the same old hold. Now a hold that another reservation is already
-- expiring (or that is being paid at this very moment) is skipped: the other one finishes the job.
-- Which holds expire, and when, is unchanged (the Safepay 20-minute grace stays).
--
-- Same definition as in db/schema.sql. Safe to run more than once. The server code works before and after it.
CREATE OR REPLACE FUNCTION expire_stale_bookings()
RETURNS INT LANGUAGE plpgsql SET search_path = public AS $$
DECLARE n INT;
BEGIN
    UPDATE bookings b SET status = 'expired'
    WHERE b.id IN (
        SELECT s.id FROM bookings s
        WHERE s.status = 'pending' AND s.hold_expires_at IS NOT NULL AND s.hold_expires_at < now()
          AND (s.hold_expires_at < now() - interval '20 minutes'
               OR NOT EXISTS (SELECT 1 FROM payments p
                              WHERE p.booking_id = s.id AND p.gateway = 'safepay'
                                AND p.status IN ('initiated', 'pending') AND p.gateway_txn_id IS NOT NULL))
        FOR UPDATE SKIP LOCKED
    )
    AND b.status = 'pending';
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
END;
$$;
