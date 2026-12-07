import { createHash, randomInt } from 'node:crypto';
import { query, one, withTransaction } from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { isStaff, ADMIN_ROLES, MANAGER_ROLES } from '../../middleware/auth.js';
import { cnicDigits, cnicDisplay, cnicMasked } from '../../utils/cnic.js';
import { sendSms, smsEnabled } from '../../utils/sms.js';
import { findFare } from '../fares/fares.service.js';
import { seatOrder } from '../../utils/seats.js';
import { slipsOfBooking } from '../loads/loads.service.js';

const MAX_PENDING_PER_USER = 3;
const round2 = (n) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------
export async function getBookingDetail(id, client) {
  const booking = await one(
    `SELECT bk.id, bk.pnr, bk.user_id, bk.trip_id, bk.status, bk.channel, bk.contact_name, bk.contact_phone,
            bk.contact_email, bk.subtotal, bk.discount_amount, bk.tax_amount, bk.total_amount, bk.currency,
            bk.hold_expires_at, bk.confirmed_at, bk.cancelled_at, bk.cancel_reason, bk.created_at, bk.holder_cnic,
            r.name AS route_name, t.departure_at AS trip_departure_at, t.status AS trip_status, b.bus_class,
            bt.name AS boarding_terminal, dt.name AS dropping_terminal,
            t.departure_at + make_interval(mins => bs.minutes_from_origin) AS boarding_at,
            t.departure_at + make_interval(mins => ds.minutes_from_origin - ds.stay_minutes) AS dropping_at
     FROM bookings bk
     JOIN trips t        ON t.id = bk.trip_id
     JOIN routes r       ON r.id = t.route_id
     JOIN buses b        ON b.id = t.bus_id
     JOIN route_stops bs ON bs.id = bk.boarding_stop_id JOIN terminals bt ON bt.id = bs.terminal_id
     JOIN route_stops ds ON ds.id = bk.dropping_stop_id JOIN terminals dt ON dt.id = ds.terminal_id
     WHERE bk.id = $1`,
    [id],
    client,
  );
  if (!booking) return null;
  const { rows: tickets } = await query(
    `SELECT tk.id, tk.ticket_no, ls.seat_number, tk.passenger_name, tk.passenger_gender, tk.passenger_age,
            tk.fare_amount, tk.status
     FROM tickets tk JOIN layout_seats ls ON ls.id = tk.seat_id
     WHERE tk.booking_id = $1 ORDER BY ${seatOrder('ls')}`,
    [id],
    client,
  );
  const { rows: payments } = await query(
    `SELECT id, method, status, amount, currency, paid_at, created_at FROM payments WHERE booking_id = $1 ORDER BY created_at`,
    [id],
    client,
  );
  const { rows: refunds } = await query(
    `SELECT id, amount, cancellation_fee, status, channel, created_at, processed_at FROM refunds WHERE booking_id = $1 ORDER BY created_at`,
    [id],
    client,
  );
  // The full CNIC never leaves the server: staff confirm it by typing it in (see counterCancel).
  const { holderCnic, ...rest } = booking;
  const loadSlips = await slipsOfBooking(id, client); // extra luggage paid (LD slips), cancelled ones included
  return { ...rest, holderCnicMasked: cnicMasked(holderCnic), tickets, payments, refunds, loadSlips };
}

export function assertCanAccess(booking, user) {
  if (!booking) throw AppError.notFound('Booking not found');
  if (isStaff(user)) return;
  // Return 404 rather than 403 so booking ids cannot be probed.
  if (!user || booking.userId !== user.id) throw AppError.notFound('Booking not found');
}

// ---------------------------------------------------------------------------
// Promo codes
// ---------------------------------------------------------------------------
async function applyPromo(client, { code, routeId, subtotal, userId }) {
  const promo = await one(
    `SELECT * FROM promo_codes
     WHERE upper(code) = upper($1) AND is_active AND now() BETWEEN valid_from AND valid_to
     FOR UPDATE`,
    [code],
    client,
  );
  const invalid = () => AppError.unprocessable('Promo code is invalid or has expired');
  if (!promo) throw invalid();
  if (promo.routeId && promo.routeId !== routeId) throw AppError.unprocessable('Promo code is not valid for this route');
  if (promo.usageLimit !== null) {
    // Uses already paid for, plus bookings holding the code that are not paid yet (the code row is locked above,
    // so two customers cannot both take the last use). A hold that expires or is cancelled frees its use again.
    const held = await one(`SELECT count(*)::int AS n FROM bookings WHERE promo_code_id = $1 AND status = 'pending'`, [promo.id], client);
    if (promo.timesUsed + held.n >= promo.usageLimit) throw invalid();
  }
  if (subtotal < promo.minBookingAmount) {
    throw AppError.unprocessable(`Promo code requires a minimum booking of ${promo.minBookingAmount}`);
  }
  if (userId) {
    const used = await one(
      `SELECT count(*)::int AS n FROM bookings
       WHERE user_id = $1 AND promo_code_id = $2 AND status IN ('pending','confirmed','completed')`,
      [userId, promo.id],
      client,
    );
    if (used.n >= promo.perUserLimit) throw AppError.unprocessable('You have already used this promo code');
  }

  let discount =
    promo.discountType === 'percentage' ? round2((subtotal * promo.discountValue) / 100) : promo.discountValue;
  if (promo.maxDiscount !== null) discount = Math.min(discount, promo.maxDiscount);
  discount = Math.min(discount, subtotal);
  return { promoId: promo.id, discount: round2(discount) };
}

/**
 * What a promo code would take off a booking, WITHOUT making the booking or using the code up: the website shows it
 * when the customer presses "Apply". The same rules as the booking itself (applyPromo), on the same fare the booking
 * would charge. The booking checks the code again when it is made: this is only a preview.
 * Online customers only (promotions are not for the counter).
 */
export async function previewPromo(user, { tripId, boardingStopId, droppingStopId, seats, code }) {
  if (isStaff(user)) throw AppError.unprocessable('Promo codes are for online bookings only, not at the counter.');
  return withTransaction(async (client) => {
    const trip = await one(
      `SELECT t.id, t.route_id, t.departure_at, b.bus_class FROM trips t JOIN buses b ON b.id = t.bus_id WHERE t.id = $1`,
      [tripId],
      client,
    );
    if (!trip) throw AppError.notFound('Trip not found');
    const fare = await findFare({ routeId: trip.routeId, fromStopId: boardingStopId, toStopId: droppingStopId, busClass: trip.busClass, departureAt: trip.departureAt }, client);
    if (!fare) throw AppError.unprocessable('No fare is available for the selected stops');
    const subtotal = round2(fare.amount * seats);
    const { discount } = await applyPromo(client, { code, routeId: trip.routeId, subtotal, userId: user.id });
    return { code: code.toUpperCase(), subtotal, discount, total: round2(subtotal - discount) };
  });
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
export async function createBooking(user, input) {
  const staff = isStaff(user);
  if (input.passengers.length > env.MAX_SEATS_PER_BOOKING) {
    throw AppError.badRequest(`A booking can have at most ${env.MAX_SEATS_PER_BOOKING} seats`);
  }
  // Customers can only book online channels; counter/phone/agent are staff-only.
  const channel = staff ? input.channel ?? 'counter' : input.channel === 'mobile_app' ? 'mobile_app' : 'web';

  return withTransaction(async (client) => {
    await client.query(`SELECT expire_stale_bookings()`);

    if (!staff) {
      // One booking at a time per customer: the account row is locked first, so several requests sent at the same
      // moment are counted one after another and cannot all slip under the limit together.
      await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [user.id]);
      const pending = await one(
        `SELECT count(*)::int AS n FROM bookings WHERE user_id = $1 AND status = 'pending'`,
        [user.id],
        client,
      );
      if (pending.n >= MAX_PENDING_PER_USER) {
        throw new AppError(429, 'You have too many unpaid bookings. Pay or cancel them first.', 'TOO_MANY_PENDING');
      }
    }

    // Lock the trip row in share mode so it cannot be cancelled mid-booking.
    const trip = await one(
      `SELECT t.id, t.route_id, t.status, t.booking_open, t.booking_closes_at, t.departure_at, t.delay_minutes, b.bus_class
       FROM trips t JOIN buses b ON b.id = t.bus_id
       WHERE t.id = $1 FOR SHARE OF t`,
      [input.tripId],
      client,
    );
    if (!trip) throw AppError.notFound('Trip not found');

    // Booking holder's CNIC. Customer: their account's CNIC, always; an account without one (made before CNICs
    // were asked for, or by phone code) gets the one typed now, saved for every later booking. Staff: the
    // walk-in customer's CNIC they typed.
    // Required on every new booking (one per booking: a family travels on one CNIC). It is what the counter
    // checks before a refund. Bookings made before it was required have none (see counterCancel).
    let holderCnic = null;
    if (staff) {
      if (input.holderCnic) holderCnic = cnicDigits(input.holderCnic);
    } else {
      const acct = await one(`SELECT cnic FROM users WHERE id = $1 FOR UPDATE`, [user.id], client);
      if (acct?.cnic) holderCnic = cnicDigits(acct.cnic);
      else if (input.holderCnic) {
        holderCnic = cnicDigits(input.holderCnic);
        await client.query(`UPDATE users SET cnic = $2 WHERE id = $1`, [user.id, cnicDisplay(holderCnic)]);
      }
    }
    if (!holderCnic) {
      throw new AppError(400, "Enter the booking holder's CNIC (13 digits, like 35202-1234567-1).", 'CNIC_REQUIRED');
    }

    // Online bookings, once SMS is set up: the contact mobile must have been verified with a code (asked once
    // per number). While SMS is off this step is skipped.
    if (!staff && smsEnabled()) {
      const ok = await one(`SELECT 1 FROM verified_phones WHERE user_id = $1 AND phone = $2`, [user.id, input.contact.phone], client);
      if (!ok) {
        throw new AppError(428, 'Please verify your mobile number with the code we send by SMS.', 'PHONE_NOT_VERIFIED');
      }
    }

    // A bus that has left its first terminal can still be booked from the terminals ahead of it.
    if (!['scheduled', 'delayed', 'boarding', 'departed'].includes(trip.status) || !trip.bookingOpen) {
      throw AppError.unprocessable('Booking is closed for this trip');
    }
    const stop = await one(
      `SELECT rs.minutes_from_origin, rs.terminal_id, rs.is_boarding_point, c.name AS city FROM route_stops rs JOIN terminals tm ON tm.id = rs.terminal_id
       JOIN cities c ON c.id = tm.city_id WHERE rs.id = $1 AND rs.route_id = $2`,
      [input.boardingStopId, trip.routeId],
      client,
    );
    if (!stop) throw AppError.badRequest('That boarding terminal is not on this trip.');
    // A stop where passengers only get off (a qasba has no counter): tickets are not sold from it. The conductor
    // adds passengers picked up there as road passengers.
    if (!stop.isBoardingPoint) throw AppError.badRequest(`Tickets are not sold from ${stop.city}: passengers only get off there.`);
    const drop = await one(`SELECT is_dropping_point FROM route_stops WHERE id = $1 AND route_id = $2`, [input.droppingStopId, trip.routeId], client);
    if (!drop?.isDroppingPoint) throw AppError.badRequest('Passengers do not get off at that stop on this route.');
    // Counter staff sell seats that board at their OWN terminal: the cash they take is counted on that terminal's
    // voucher. (Their screens only offer those buses; this is the same rule on the server.) Managers and admins: anywhere.
    if (user.role === 'agent' && stop.terminalId !== user.terminalId) {
      throw new AppError(
        403,
        user.terminalId
          ? `Counter staff sell tickets that board at their own terminal. This one boards at ${stop.city}: its counter, or a manager, sells it.`
          : 'Your account has no terminal. Ask an admin to set one.',
        'NOT_YOUR_TERMINAL',
      );
    }
    // When the bus is due at the boarding terminal, delays included.
    const dueAt = new Date(trip.departureAt).getTime() + (stop.minutesFromOrigin + (trip.delayMinutes ?? 0)) * 60_000;
    // Booking from a terminal closes when its voucher is generated (the trip row lock above keeps this exact).
    const closed = await one(
      `SELECT voucher_no FROM trip_vouchers WHERE trip_id = $1 AND boarding_stop_id = $2 AND status IN ('generated', 'replaced') LIMIT 1`,
      [trip.id, input.boardingStopId],
      client,
    );
    if (closed) throw AppError.unprocessable('Booking from this terminal has closed: its voucher has been generated.');
    // Promotions are for online bookings only (meeting, 16).
    if (staff && input.promoCode) throw AppError.unprocessable('Promo codes are for online bookings only, not at the counter.');
    const now = Date.now();
    if (staff) {
      // Counter (all staff): until the bus's departure time from this terminal, a reported delay included, and
      // until the terminal's voucher (checked above). A bus that is late but still here is given a delay first
      // (Trips & boarding), which moves this time and opens selling again.
      if (dueAt <= now) {
        throw new AppError(
          422,
          `This bus's departure time from ${stop.city} has passed, so tickets can no longer be sold on it. If it is late and still here, report the delay first (Trips & boarding).`,
          'DEPARTURE_PASSED',
        );
      }
    } else if (dueAt - env.ONLINE_CUTOFF_MINUTES * 60_000 <= now) {
      throw AppError.unprocessable(
        `Online booking from ${stop.city} has closed (${env.ONLINE_CUTOFF_MINUTES} minutes before the bus arrives). Please book at the ${stop.city} counter.`,
      );
    }

    // Price is always computed server-side; the client never sends amounts.
    const fare = await findFare(
      {
        routeId: trip.routeId,
        fromStopId: input.boardingStopId,
        toStopId: input.droppingStopId,
        busClass: trip.busClass,
        departureAt: trip.departureAt,
      },
      client,
    );
    if (!fare) throw AppError.unprocessable('No fare is available for the selected stops');

    const subtotal = round2(fare.amount * input.passengers.length);
    let promoId = null;
    let discount = 0;
    if (input.promoCode) {
      ({ promoId, discount } = await applyPromo(client, {
        code: input.promoCode,
        routeId: trip.routeId,
        subtotal,
        userId: staff ? null : user.id,
      }));
    }

    // Stop order / route membership is enforced by the bookings_validate_stops trigger.
    const booking = await one(
      `INSERT INTO bookings (user_id, trip_id, boarding_stop_id, dropping_stop_id, contact_name, contact_phone,
                             contact_email, channel, booked_by_agent_id, promo_code_id, subtotal, discount_amount,
                             currency, hold_expires_at, notes, holder_cnic)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() + make_interval(mins => $14), $15, $16)
       RETURNING id`,
      [
        staff ? input.customerId ?? null : user.id,
        trip.id,
        input.boardingStopId,
        input.droppingStopId,
        input.contact.name,
        input.contact.phone,
        input.contact.email ?? null,
        channel,
        staff ? user.id : null,
        promoId,
        subtotal,
        discount,
        fare.currency,
        env.BOOKING_HOLD_MINUTES,
        staff ? input.notes ?? null : null,
        holderCnic,
      ],
      client,
    );

    // Seat ownership and bookability are enforced by the tickets_validate_seat trigger, the side-by-side
    // gender rule by tickets_validate_seat_neighbours, and double booking by tickets_trip_seat_active_uq.
    for (const p of input.passengers) {
      await client.query(
        `INSERT INTO tickets (booking_id, trip_id, seat_id, passenger_name, passenger_gender, passenger_age,
                              passenger_cnic, passenger_phone, fare_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'held')`,
        [booking.id, trip.id, p.seatId, p.name, p.gender, p.age ?? null, p.cnic ?? null, p.phone ?? null, fare.amount],
      );
    }

    // A promo code that covers the whole fare (the admin decides the discount, 100% included): there is nothing to
    // pay, so the booking is confirmed now. Without this it stayed "pending" with a Rs 0 total that no payment can
    // settle (a payment must be above zero) until its hold ran out.
    if (subtotal - discount <= 0) await confirmBookingInTx(client, booking.id);

    return getBookingDetail(booking.id, client);
  });
}

// ---------------------------------------------------------------------------
// Confirm (called after a successful payment, inside the payment transaction)
// ---------------------------------------------------------------------------
/**
 * An expired booking's tickets were cancelled when its hold ended. Put them back on hold so the booking can be
 * confirmed, but only while the trip has not left and every seat is still free (the active-seat unique index
 * decides that). Returns false, with nothing changed, if any seat was taken meanwhile.
 */
async function reclaimExpiredSeats(client, bookingId) {
  const trip = await one(
    `SELECT t.status, t.departure_at > now() AS upcoming FROM bookings bk JOIN trips t ON t.id = bk.trip_id WHERE bk.id = $1`,
    [bookingId],
    client,
  );
  if (!trip?.upcoming || !['scheduled', 'delayed', 'boarding'].includes(trip.status)) return false;
  await client.query('SAVEPOINT reclaim_seats');
  try {
    await client.query(`UPDATE tickets SET status = 'held' WHERE booking_id = $1 AND status = 'cancelled'`, [bookingId]);
    await client.query('RELEASE SAVEPOINT reclaim_seats');
    return true;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT reclaim_seats');
    // A seat now belongs to another booking, or a passenger of the other gender now sits beside it.
    if (err.code === '23505' || err.code === 'NKG01') return false;
    throw err;
  }
}

export async function confirmBookingInTx(client, bookingId) {
  const bk = await one(`SELECT id, status, promo_code_id, user_id, contact_phone FROM bookings WHERE id = $1 FOR UPDATE`, [bookingId], client);
  if (!bk) throw AppError.notFound('Booking not found');
  if (bk.status === 'confirmed') return { confirmed: true, alreadyConfirmed: true };
  if (bk.status === 'expired') {
    // Paid after the hold ran out (Safepay told us late). Re-take the same seats if nobody else has them.
    if (!(await reclaimExpiredSeats(client, bookingId))) return { confirmed: false, status: bk.status };
  } else if (bk.status !== 'pending') {
    return { confirmed: false, status: bk.status };
  }

  // The seats are held by this booking: still pending, or just reclaimed above.
  await client.query(`UPDATE bookings SET status = 'confirmed' WHERE id = $1`, [bookingId]);
  if (bk.promoCodeId) {
    await client.query(`UPDATE promo_codes SET times_used = times_used + 1 WHERE id = $1`, [bk.promoCodeId]);
  }
  await client.query(
    `INSERT INTO notifications (user_id, booking_id, channel, recipient, template, payload)
     VALUES ($1, $2, 'sms', $3, 'booking_confirmed', '{}'::jsonb)`,
    [bk.userId, bookingId, bk.contactPhone],
  );
  return { confirmed: true };
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------
/**
 * What a cancellation gives back. The percentage applies to the FARE the customer is still out of pocket for:
 *  - each payment counts for what is left of it after the refunds already recorded against it, so a duplicate
 *    payment that has its own full refund (two browser tabs) is not refunded a second time here;
 *  - never more than the booking's total, and never more than the money still held.
 * Before this, the percentage was taken of every payment added together: a booking paid twice and then cancelled
 * was refunded more than was ever received.
 */
async function refundQuote(client, booking) {
  const { rows: pays } = await query(
    `SELECT p.id, p.method::text AS method,
            p.amount - COALESCE((SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = p.id AND r.status <> 'rejected'), 0) AS remaining
     FROM payments p
     WHERE p.booking_id = $1 AND p.status = 'succeeded'
     ORDER BY 3 DESC, p.paid_at NULLS LAST, p.id`,
    [booking.id],
    client,
  );
  const live = pays.map((p) => ({ ...p, remaining: Number(p.remaining) })).filter((p) => p.remaining > 0);
  const held = round2(live.reduce((s, p) => s + p.remaining, 0));
  // The refund goes against the payment with the most left (the fare payment).
  const top = live[0] ?? null;
  const paid = {
    total: Math.min(held, Number(booking.totalAmount ?? held)),
    paymentId: top?.id ?? null,
    method: top?.method ?? null,
  };
  const hoursBefore = (new Date(booking.departureAt).getTime() - Date.now()) / 3_600_000;
  if (hoursBefore <= 0) {
    return { paid: paid.total, refundPercent: 0, refundAmount: 0, fee: paid.total, paymentId: paid.paymentId, method: paid.method, hoursBefore };
  }

  const policy = await one(
    `SELECT refund_percent FROM cancellation_policies
     WHERE is_active AND min_hours_before <= $1 ORDER BY min_hours_before DESC LIMIT 1`,
    [Math.floor(hoursBefore)],
    client,
  );
  const pct = policy?.refundPercent ?? 0;
  const refundAmount = Math.min(round2((paid.total * pct) / 100), top?.remaining ?? 0);
  return {
    paid: paid.total,
    refundPercent: pct,
    refundAmount,
    fee: round2(paid.total - refundAmount),
    paymentId: paid.paymentId,
    method: paid.method,
    hoursBefore: Math.floor(hoursBefore),
  };
}

/** Passengers are marked boarded when the bus leaves their terminal; cancelling the booking frees those seats too. */
export async function releaseBoarded(client, bookingId) {
  await client.query(`UPDATE tickets SET status = 'cancelled' WHERE booking_id = $1 AND status = 'boarded'`, [bookingId]);
}

async function lockBookingWithTrip(client, id) {
  return one(
    `SELECT bk.id, bk.pnr, bk.user_id, bk.status, bk.holder_cnic, bk.contact_phone, bk.total_amount,
            t.departure_at, t.status AS trip_status
     FROM bookings bk JOIN trips t ON t.id = bk.trip_id
     WHERE bk.id = $1 FOR UPDATE OF bk`,
    [id],
    client,
  );
}

export async function getCancellationQuote(id, user) {
  return withTransaction(async (client) => {
    const bk = await lockBookingWithTrip(client, id);
    assertCanAccess(bk, user);
    if (!['pending', 'confirmed'].includes(bk.status)) throw AppError.unprocessable(`Booking is ${bk.status}`);
    const q = await refundQuote(client, bk);
    return { refundPercent: q.refundPercent, paid: q.paid, refundAmount: q.refundAmount, cancellationFee: q.fee, hoursBeforeDeparture: q.hoursBefore };
  });
}

export async function cancelBooking(id, user, reason) {
  return withTransaction(async (client) => {
    const bk = await lockBookingWithTrip(client, id);
    assertCanAccess(bk, user);
    if (!['pending', 'confirmed'].includes(bk.status)) throw AppError.unprocessable(`Booking is already ${bk.status}`);
    if (!['scheduled', 'delayed'].includes(bk.tripStatus) && !isStaff(user)) {
      throw AppError.unprocessable('This booking can no longer be cancelled online');
    }
    // A PAID booking of someone else: counter staff and managers cancel it with the counter refund, which confirms
    // the holder (CNIC) first. Only an admin may cancel one without the customer (the refund then waits for approval).
    // Unpaid holds, and a staff member's own booking, are cancelled here as before.
    if (bk.status === 'confirmed' && isStaff(user) && bk.userId !== user.id && !ADMIN_ROLES.includes(user.role)) {
      throw new AppError(
        403,
        "A paid booking is cancelled with the counter refund, which checks the customer's CNIC first. Use \"Cancel and refund (customer at counter)\".",
        'USE_COUNTER_REFUND',
      );
    }

    let refund = null;
    if (bk.status === 'confirmed') {
      const q = await refundQuote(client, bk);
      if (q.refundAmount > 0 && q.paymentId) {
        refund = await one(
          `INSERT INTO refunds (payment_id, booking_id, amount, cancellation_fee, status, reason)
           VALUES ($1, $2, $3, $4, 'requested', $5) RETURNING id, amount, cancellation_fee, status`,
          [q.paymentId, bk.id, q.refundAmount, q.fee, reason ?? 'Cancelled by customer'],
          client,
        );
      }
    }

    // Trigger bookings_status_change releases all seats (boarded ones here: the trigger leaves them alone).
    await releaseBoarded(client, bk.id);
    await client.query(`UPDATE bookings SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [
      bk.id,
      reason ?? null,
    ]);
    return { booking: await getBookingDetail(bk.id, client), refund };
  });
}

/** After a refund is paid out: the payment becomes refunded, or partially refunded while money is still kept. */
export async function markPaymentRefunded(client, paymentId) {
  await client.query(
    `UPDATE payments p SET status = CASE
        WHEN (SELECT COALESCE(sum(amount), 0) FROM refunds WHERE payment_id = p.id AND status = 'processed') >= p.amount
        THEN 'refunded'::payment_status ELSE 'partially_refunded'::payment_status END
     WHERE p.id = $1`,
    [paymentId],
  );
}

// ---------------------------------------------------------------------------
// Counter cancellation: staff cancel a paid booking for a customer standing at any New Khan counter.
//  - The refund is worked out by the cancellation rules, never typed in.
//  - Paid in cash: the refund is paid out in cash there and then (recorded as processed by that staff member).
//  - Paid online: the booking is cancelled, and the refund waits for a super admin to approve it online.
//  - Before anything happens the holder is confirmed: the CNIC typed in must match the booking's. Older bookings
//    made before CNICs were required have none: a manager or admin approves the refund themselves, or (once SMS
//    is set up) the code sent by SMS to the booking's phone number is entered.
// ---------------------------------------------------------------------------
const CODE_TTL_MINUTES = 10;
const CODE_MAX_ATTEMPTS = 5;
const CODES_PER_HOUR = 5;
const codeHash = (bookingId, code) => createHash('sha256').update(`${bookingId}:${code}`).digest('hex');
const maskPhone = (p) => (p ? `${p.slice(0, 4)}•••••${p.slice(-3)}` : null);
const refundHow = (q) => (!q || q.refundAmount <= 0 || !q.paymentId ? 'none' : q.method === 'cash' ? 'cash_now' : 'online_approval');

function assertCounterCancellable(bk) {
  if (!bk) throw AppError.notFound('Booking not found');
  if (bk.status !== 'confirmed') throw AppError.unprocessable(`Only a paid booking is cancelled and refunded here. This one is ${bk.status}.`);
  if (!['scheduled', 'delayed', 'boarding'].includes(bk.tripStatus)) {
    throw AppError.unprocessable(`The trip is ${bk.tripStatus}, so this booking can no longer be cancelled.`);
  }
}

/**
 * How the holder is confirmed: the CNIC on the booking; for older bookings with none, a code sent by SMS when SMS
 * is set up, otherwise a manager or admin approves it themselves ('manager').
 */
function identityCheckFor(bk, staff) {
  if (bk.holderCnic) return 'cnic';
  return smsEnabled() ? 'sms_code' : 'manager';
}
const isManager = (u) => MANAGER_ROLES.includes(u?.role);

/** What the counter screen shows before cancelling: the refund, how it is paid, and how to confirm the holder. */
export async function getCounterQuote(id, staff) {
  return withTransaction(async (client) => {
    const bk = await lockBookingWithTrip(client, id);
    assertCounterCancellable(bk);
    const q = await refundQuote(client, bk);
    return {
      pnr: bk.pnr,
      paid: q.paid,
      paidBy: q.method,
      refundPercent: q.refundPercent,
      refundAmount: q.refundAmount,
      cancellationFee: q.fee,
      hoursBeforeDeparture: q.hoursBefore,
      refundHow: refundHow(q),
      identityCheck: identityCheckFor(bk, staff),
      // Managers and admins may approve a refund of a booking that has no CNIC, writing how they checked.
      canApproveWithoutCnic: !bk.holderCnic && isManager(staff),
      holderCnicMasked: cnicMasked(bk.holderCnic),
      phoneMasked: maskPhone(bk.contactPhone),
      // Extra load slips still counted: the counter warns to cancel them too when refunding.
      loadSlips: (await slipsOfBooking(bk.id, client)).filter((s) => s.status === 'active').map((s) => ({ id: s.id, slipNo: s.slipNo, amount: s.amount, takenBy: s.takenBy, onVoucher: Boolean(s.voucherId) })),
    };
  });
}

/** Sends a one-time code to the booking's phone, for bookings that have no CNIC on file. */
export async function sendCounterCode(id, staff) {
  const bk = await one(`SELECT id, pnr, status, holder_cnic, contact_phone FROM bookings WHERE id = $1`, [id]);
  if (!bk) throw AppError.notFound('Booking not found');
  if (bk.status !== 'confirmed') throw AppError.unprocessable(`This booking is ${bk.status}.`);
  if (bk.holderCnic) throw AppError.unprocessable('This booking has a CNIC on file. Check the CNIC instead.');
  if (!smsEnabled() && env.isProd) {
    throw AppError.unprocessable('SMS is not set up yet. A manager or admin can approve this refund instead.');
  }
  const recent = await one(
    `SELECT count(*)::int AS n FROM refund_codes WHERE booking_id = $1 AND created_at > now() - interval '1 hour'`,
    [bk.id],
  );
  if (recent.n >= CODES_PER_HOUR) throw new AppError(429, 'Too many codes sent for this booking. Try again later.', 'TOO_MANY_CODES');

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const sms = await sendSms(
    bk.contactPhone,
    `New Khan: code ${code} lets the counter cancel booking ${bk.pnr} and refund it. Valid ${CODE_TTL_MINUTES} minutes. Only share it at a New Khan counter.`,
    { kind: 'refund_code', bookingId: bk.id },
  );
  await withTransaction(async (client) => {
    await client.query(`UPDATE refund_codes SET used_at = now() WHERE booking_id = $1 AND used_at IS NULL`, [bk.id]);
    await client.query(
      `INSERT INTO refund_codes (booking_id, code_hash, sent_to, requested_by, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
      [bk.id, codeHash(bk.id, code), bk.contactPhone, staff.id, CODE_TTL_MINUTES],
    );
  });
  // No SMS provider yet (development only): hand the code back so the flow can be tested.
  return { sentTo: maskPhone(bk.contactPhone), expiresInMinutes: CODE_TTL_MINUTES, ...(sms.sent ? {} : { devCode: code }) };
}

/** Checks the SMS code. Wrong tries are counted outside the cancel transaction so a failure cannot undo them. */
async function verifyCounterCode(bookingId, code) {
  const rc = await one(
    `UPDATE refund_codes SET attempts = attempts + 1
     WHERE id = (SELECT id FROM refund_codes WHERE booking_id = $1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1)
     RETURNING id, code_hash, attempts, expires_at > now() AS live`,
    [bookingId],
  );
  if (!rc || !rc.live || rc.attempts > CODE_MAX_ATTEMPTS) {
    throw new AppError(422, 'The code has expired or was tried too many times. Send a new code.', 'CODE_EXPIRED');
  }
  if (codeHash(bookingId, String(code).trim()) !== rc.codeHash) {
    throw new AppError(422, 'The code is not correct. Do not cancel or refund.', 'IDENTITY_MISMATCH');
  }
  return rc.id;
}

export async function counterCancel(id, staff, { cnic, code, reason }) {
  // Confirm the holder first.
  const pre = await one(`SELECT id, holder_cnic FROM bookings WHERE id = $1`, [id]);
  if (!pre) throw AppError.notFound('Booking not found');
  let identityCheck;
  let codeId = null;
  if (pre.holderCnic) {
    if (!cnic) throw AppError.badRequest("Enter the customer's CNIC.");
    if (cnicDigits(cnic) !== pre.holderCnic) {
      throw new AppError(422, 'This CNIC does not match the booking holder. Do not cancel or refund.', 'IDENTITY_MISMATCH');
    }
    identityCheck = 'cnic';
  } else if (code) {
    // Older booking without a CNIC: the code sent to the booking's phone...
    codeId = await verifyCounterCode(pre.id, code);
    identityCheck = 'sms_code';
  } else if (isManager(staff)) {
    // ...or a manager / admin confirms the holder themselves (always allowed; the only way while SMS is off).
    if (!reason || reason.trim().length < 5) {
      throw AppError.badRequest('This booking has no CNIC. Write how you confirmed the customer (at least 5 characters) to approve the refund.');
    }
    identityCheck = 'manager';
  } else {
    throw new AppError(
      403,
      smsEnabled()
        ? "This booking has no CNIC. Send a code to the booking's phone, or ask a manager to approve the refund."
        : 'This booking was made before CNICs were required. A manager or admin must approve this refund.',
      'MANAGER_APPROVAL_REQUIRED',
    );
  }

  const note = reason ?? 'Cancelled at the counter';
  return withTransaction(async (client) => {
    const bk = await lockBookingWithTrip(client, id);
    assertCounterCancellable(bk);
    const q = await refundQuote(client, bk);
    const how = refundHow(q);

    let refund = null;
    if (how !== 'none') {
      const cash = how === 'cash_now';
      refund = await one(
        `INSERT INTO refunds (payment_id, booking_id, amount, cancellation_fee, status, reason, channel, identity_check,
                              processed_by, processed_at)
         VALUES ($1, $2, $3, $4, $5::refund_status, $6, $7, $8, $9, CASE WHEN $5::refund_status = 'processed' THEN now() END)
         RETURNING id, amount, cancellation_fee, status, channel`,
        [q.paymentId, bk.id, q.refundAmount, q.fee, cash ? 'processed' : 'requested', note, cash ? 'counter' : 'online',
          identityCheck, cash ? staff.id : null],
        client,
      );
      if (cash) await markPaymentRefunded(client, q.paymentId);
    }
    if (codeId) await client.query(`UPDATE refund_codes SET used_at = now() WHERE id = $1`, [codeId]);

    // Trigger bookings_status_change releases all seats (boarded ones here: the trigger leaves them alone).
    await releaseBoarded(client, bk.id);
    await client.query(`UPDATE bookings SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [bk.id, note]);
    return { booking: await getBookingDetail(bk.id, client), refund, refundHow: how, identityCheck };
  });
}

// ---------------------------------------------------------------------------
// Undo a counter sale: the counter screen sells and prints in one press, with no "are you sure" step. A sale made
// by mistake is undone by the clerk who made it, straight after (the Undo button shows for 15 seconds; the server
// allows 15 more, counted from when the booking was saved, for a slow connection and the time the sale itself
// takes). The whole cash is handed back: no cancellation fee, nothing to approve. Not once the terminal's voucher
// is generated (the cash is counted on it), and not while the booking has an active extra-luggage slip (cancel that
// first). Anything later goes through the counter refund.
// ---------------------------------------------------------------------------
export const UNDO_SALE_SECONDS = 15;
const UNDO_SALE_GRACE_SECONDS = UNDO_SALE_SECONDS + 15;

export async function undoCounterSale(id, staff) {
  return withTransaction(async (client) => {
    const bk = await one(
      `SELECT bk.id, bk.pnr, bk.status, bk.channel::text AS channel, bk.booked_by_agent_id, bk.trip_id, bk.boarding_stop_id,
              bk.created_at > now() - make_interval(secs => $2) AS recent
       FROM bookings bk WHERE bk.id = $1 FOR UPDATE OF bk`,
      [id, UNDO_SALE_GRACE_SECONDS],
      client,
    );
    if (!bk) throw AppError.notFound('Booking not found');
    if (bk.bookedByAgentId !== staff.id || bk.channel !== 'counter') {
      throw new AppError(403, 'Only the person who sold this ticket at the counter can undo the sale.', 'UNDO_NOT_ALLOWED');
    }
    if (bk.status !== 'confirmed') throw AppError.unprocessable(`This booking is already ${bk.status}.`);
    if (!bk.recent) {
      throw new AppError(422, 'A sale can only be undone in the first 15 seconds. Use "Cancel and refund (customer at counter)" instead.', 'UNDO_EXPIRED');
    }
    // The trip row is locked the same way a sale locks it, so a voucher cannot be generated at the same moment.
    await client.query(`SELECT id FROM trips WHERE id = $1 FOR SHARE`, [bk.tripId]);
    const voucher = await one(
      `SELECT voucher_no FROM trip_vouchers WHERE trip_id = $1 AND boarding_stop_id = $2 AND status IN ('generated', 'replaced') LIMIT 1`,
      [bk.tripId, bk.boardingStopId],
      client,
    );
    if (voucher) {
      throw new AppError(422, `Voucher ${voucher.voucherNo} has been generated for this bus, so the sale can no longer be undone. Use the counter refund.`, 'UNDO_EXPIRED');
    }
    if ((await slipsOfBooking(bk.id, client)).some((s) => s.status === 'active')) {
      throw AppError.unprocessable('This ticket has an extra-luggage slip. Cancel the slip first, then undo the sale.');
    }

    // Every payment on it is handed back in full (a counter sale is paid in cash).
    const { rows: pays } = await query(
      `SELECT p.id, p.method::text AS method,
              p.amount - COALESCE((SELECT sum(r.amount) FROM refunds r WHERE r.payment_id = p.id AND r.status <> 'rejected'), 0) AS remaining
       FROM payments p WHERE p.booking_id = $1 AND p.status = 'succeeded'`,
      [bk.id],
      client,
    );
    if (pays.some((p) => p.method !== 'cash' && Number(p.remaining) > 0)) {
      throw AppError.unprocessable('This booking was not paid in cash at the counter. Use the counter refund.');
    }
    let refunded = 0;
    for (const p of pays) {
      const amount = round2(Number(p.remaining));
      if (amount <= 0) continue;
      await client.query(
        `INSERT INTO refunds (payment_id, booking_id, amount, cancellation_fee, status, reason, channel, processed_by, processed_at)
         VALUES ($1, $2, $3, 0, 'processed', 'Sale undone at the counter straight after the sale', 'counter', $4, now())`,
        [p.id, bk.id, amount, staff.id],
      );
      await markPaymentRefunded(client, p.id);
      refunded = round2(refunded + amount);
    }

    // Trigger bookings_status_change releases all seats.
    await client.query(`UPDATE bookings SET status = 'cancelled', cancel_reason = 'Sale undone at the counter' WHERE id = $1`, [bk.id]);
    return { booking: await getBookingDetail(bk.id, client), refunded };
  });
}
