/**
 * The conductor's screen (meeting notes 13, 14, 29, 35):
 *   GET  /conductor/voucher/:no               open the trip of a voucher number: seat map, passengers, stops
 *   POST /conductor/trips/:tripId/passengers  book a road passenger on an empty seat (fare typed in, or free)
 *   POST /conductor/tickets/:ticketId/no-show passenger did not travel, with a note: the seat is free for the
 *                                             terminals ahead (only once the bus has left the passenger's terminal)
 *   POST /conductor/tickets/:ticketId/travelled  undo that: the passenger is on the bus (while the seat is unsold)
 *   POST /conductor/tickets/:ticketId/got-off  passenger got off at a qasba (stop-only town), at their destination or
 *                                             earlier (their choice, no refund): the seat is free for the stops ahead
 *   POST /conductor/tickets/:ticketId/back-on  undo that (while the seat is unsold)
 *   POST /conductor/tickets/:ticketId/load-slips  extra load paid on the bus by a road passenger (an LD slip on the booking)
 * Who may use it: the trip's conductor (their login is linked on the Conductors page), the trip's stand-in staff
 * member, and managers and admins for any trip.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, one, withTransaction } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth, requireRole, EMPLOYEE_ROLES, MANAGER_ROLES } from '../../middleware/auth.js';
import { AppError } from '../../utils/AppError.js';
import { audit } from '../../utils/audit.js';
import { bigIdParam, cnic, gender, intId, personName, phone, text, uuid } from '../../utils/schemas.js';
import { cnicDigits } from '../../utils/cnic.js';
import { loadTrip } from '../tripvouchers/tripVouchers.service.js';
import { addConductorSlip, loadSlipsReady, slipsOfTrip } from '../loads/loads.service.js';
import { slipBody } from '../loads/loads.routes.js';

const router = Router();
router.use(requireAuth, requireRole(...EMPLOYEE_ROLES));

const ACTIVE = `('held', 'reserved', 'confirmed', 'boarded')`;

/** The trip's conductor, its stand-in, or a manager / admin. */
function assertTripAccess(user, trip) {
  if (MANAGER_ROLES.includes(user.role)) return;
  if (trip.conductorUserId && trip.conductorUserId === user.id) return;
  if (trip.standInConductorId && trip.standInConductorId === user.id) return;
  throw AppError.forbidden('This voucher belongs to a trip you are not the conductor of.');
}

/** Where road passengers board: the last terminal whose voucher has been generated. */
async function lastVoucherStop(tripId, stops, client) {
  const { rows } = await query(
    `SELECT boarding_stop_id FROM trip_vouchers WHERE trip_id = $1 AND status = 'generated'`,
    [tripId],
    client,
  );
  const ids = new Set(rows.map((r) => r.boardingStopId));
  return [...stops].reverse().find((s) => ids.has(s.id)) ?? null;
}

async function tripView(tripId, user) {
  const loaded = await loadTrip(tripId);
  if (!loaded) throw AppError.notFound('Trip not found');
  const { trip, stops } = loaded;
  assertTripAccess(user, trip);
  const stopById = new Map(stops.map((s) => [s.id, s]));
  const [seats, tickets, vouchers] = await Promise.all([
    query(`SELECT id, seat_number, row_no, col_no, deck, kind, is_bookable FROM layout_seats WHERE layout_id = $1 ORDER BY deck, row_no, col_no`, [trip.layoutId]),
    query(
      `SELECT tk.id, tk.seat_id, tk.passenger_name, tk.passenger_gender, tk.passenger_phone, tk.fare_amount, tk.status,
              tk.is_free, tk.no_show_note, tk.dropped_stop_id, tk.updated_at, bk.boarding_stop_id, bk.dropping_stop_id,
              bk.channel::text AS channel, bk.pnr, bk.id AS booking_id, bk.status::text AS booking_status
       FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id
       WHERE tk.trip_id = $1 AND tk.status IN ('held', 'reserved', 'confirmed', 'boarded', 'no_show', 'dropped_off')
       ORDER BY tk.created_at`,
      [tripId],
    ),
    query(`SELECT id, voucher_no, boarding_stop_id, terminal_name, status, generated_at FROM trip_vouchers WHERE trip_id = $1 AND status = 'generated' ORDER BY generated_at`, [tripId]),
  ]);
  const from = await lastVoucherStop(tripId, stops);
  const loads = await slipsOfTrip(tripId); // booking id -> its active extra load slips
  const loadSlipsOn = Boolean(await loadSlipsReady());
  const left = new Set(vouchers.rows.map((v) => v.boardingStopId)); // terminals the bus has left
  const manager = MANAGER_ROLES.includes(user.role);
  const open = !['arrived', 'cancelled'].includes(trip.status) || manager; // who travelled can still be changed
  const qasbasOnJourney = (t) => {
    const from = stopById.get(t.boardingStopId)?.stopOrder ?? 999;
    const to = stopById.get(t.droppingStopId)?.stopOrder ?? 0;
    return stops.filter((s) => s.isStopOnly && s.stopOrder > from && s.stopOrder <= to).map((s) => ({ id: s.id, city: s.city }));
  };
  const passengerOf = (t) => ({
    ticketId: t.id,
    name: t.passengerName,
    gender: t.passengerGender,
    phone: t.passengerPhone,
    from: stopById.get(t.boardingStopId)?.city ?? '?',
    to: stopById.get(t.droppingStopId)?.city ?? '?',
    toStopOrder: stopById.get(t.droppingStopId)?.stopOrder ?? 0,
    fare: Number(t.fareAmount) || 0,
    isFree: t.isFree,
    status: t.status,
    paid: ['confirmed', 'boarded', 'dropped_off'].includes(t.status),
    // Boarding check: green = boarded, red = did not travel, blue = got off at a qasba, grey = boards at a terminal
    // the bus has not left yet. Paid passengers are marked boarded when their terminal generates its voucher.
    boarding: ['no_show', 'dropped_off', 'boarded'].includes(t.status) ? t.status : 'waiting',
    boardsLater: !left.has(t.boardingStopId),
    canMarkNoShow: open && ['confirmed', 'boarded'].includes(t.status) && (left.has(t.boardingStopId) || manager),
    // "Got off" is only at a qasba on their journey: after where they boarded, up to their destination.
    getOffStops: open && t.status === 'boarded' ? qasbasOnJourney(t) : [],
    droppedAt: t.droppedStopId ? stopById.get(t.droppedStopId)?.city ?? '?' : null,
    freedAt: t.updatedAt,
    onRoad: t.channel === 'on_road',
    noShowNote: t.noShowNote,
    pnr: t.pnr,
    bookingId: t.bookingId,
    // Extra load: the booking's slips (one booking can be a family on several seats).
    loadSlips: loads.get(t.bookingId) ?? [],
    // Only for road passengers: a terminal's passengers pay for extra load at the counter.
    canAddLoad: loadSlipsOn && Boolean(from) && !['arrived', 'cancelled'].includes(trip.status) && t.channel === 'on_road'
      && ['confirmed', 'boarded'].includes(t.status) && t.bookingStatus === 'confirmed',
  });
  return {
    trip: {
      id: trip.id,
      status: trip.status,
      routeName: trip.routeName,
      departureAt: trip.departureAt,
      busNo: trip.registrationNo,
      driverName: trip.driverName,
      conductorName: trip.conductorName ?? trip.standInConductorName,
    },
    stops: stops.map((s) => ({ id: s.id, city: s.city, stopOrder: s.stopOrder, time: s.time, isStopOnly: s.isStopOnly, voucherGenerated: vouchers.rows.some((v) => v.boardingStopId === s.id) })),
    vouchers: vouchers.rows,
    // Road passengers board after the last terminal with a voucher and may go to any later stop.
    roadBooking: from
      ? { fromStopId: from.id, fromCity: from.city, destinations: stops.filter((s) => s.stopOrder > from.stopOrder && s.isDroppingPoint).map((s) => ({ id: s.id, city: s.city })) }
      : null,
    seats: seats.rows.map((s) => {
      const t = tickets.rows.find((x) => x.seatId === s.id && !['no_show', 'dropped_off'].includes(x.status));
      const noShow = tickets.rows.findLast((x) => x.seatId === s.id && x.status === 'no_show');
      const gotOff = tickets.rows.findLast((x) => x.seatId === s.id && x.status === 'dropped_off');
      const undoable = (x) => open && !t && ['confirmed', 'completed'].includes(x.bookingStatus);
      return {
        seatId: s.id, seatNumber: s.seatNumber, rowNo: s.rowNo, colNo: s.colNo, deck: s.deck, kind: s.kind, bookable: s.isBookable && s.kind !== 'driver' && s.kind !== 'blocked',
        passenger: t ? passengerOf(t) : null,
        // Undo "did not travel" only while the seat has not been sold again.
        noShow: noShow ? { ...passengerOf(noShow), canUndo: undoable(noShow) } : null,
        // Got off at a qasba: undo the same way, while the seat has not been sold again.
        gotOff: gotOff ? { ...passengerOf(gotOff), canUndo: undoable(gotOff) } : null,
      };
    }),
    passengers: tickets.rows.map(passengerOf).sort((a, b) => a.toStopOrder - b.toStopOrder),
    loadedAt: new Date().toISOString(),
  };
}

router.get('/voucher/:no', validate({ params: z.object({ no: z.string().regex(/^\d{10}$/, 'Voucher numbers have 10 digits') }).strict() }), async (req, res) => {
  const v = await one(
    `SELECT v.id, v.trip_id, v.status, v.voucher_no, r.voucher_no AS replaced_by_no
     FROM trip_vouchers v LEFT JOIN trip_vouchers r ON r.replaces_id = v.id WHERE v.voucher_no = $1`,
    [req.valid.params.no],
  );
  if (!v) throw AppError.notFound('No voucher with that number. Check the number on the slip.');
  if (v.status === 'void') throw AppError.unprocessable('This voucher was voided (the trip was cancelled).');
  const view = await tripView(v.tripId, req.user);
  res.set('Cache-Control', 'no-store');
  res.json({ data: { ...view, voucher: { id: v.id, voucherNo: v.voucherNo, status: v.status, replacedByNo: v.replacedByNo } } });
});

router.post(
  '/trips/:id/passengers',
  validate({
    params: bigIdParam,
    body: z
      .object({
        seatId: intId,
        name: personName,
        gender,
        phone, // required
        cnic, // required: the counter checks it before any refund
        destinationStopId: intId,
        fare: z.number().int().min(0).max(100_000),
        free: z.boolean().default(false),
      })
      .strict()
      .refine((b) => b.free || b.fare > 0, 'Enter the fare collected, or mark the passenger as free'),
  }),
  async (req, res) => {
    const tripId = req.valid.params.id;
    const b = req.valid.body;
    const out = await withTransaction(async (client) => {
      // Same lock as counter bookings and voucher generation.
      const lock = await one(`SELECT id, status FROM trips WHERE id = $1 FOR UPDATE`, [tripId], client);
      if (!lock) throw AppError.notFound('Trip not found');
      if (['cancelled', 'arrived'].includes(lock.status)) throw AppError.unprocessable(`This trip is ${lock.status}.`);
      const { trip, stops } = await loadTrip(tripId, client);
      assertTripAccess(req.user, trip);
      const from = await lastVoucherStop(tripId, stops, client);
      if (!from) throw AppError.unprocessable('Road passengers can be added once the first terminal has generated its voucher.');
      const to = stops.find((s) => s.id === b.destinationStopId);
      if (!to || to.stopOrder <= from.stopOrder) throw AppError.badRequest(`Choose a destination after ${from.city}.`);
      const seat = await one(`SELECT id FROM layout_seats WHERE id = $1 AND layout_id = $2 AND is_bookable`, [b.seatId, trip.layoutId], client);
      if (!seat) throw AppError.badRequest('That seat is not on this bus.');
      const taken = await one(`SELECT id FROM tickets WHERE trip_id = $1 AND seat_id = $2 AND status IN ${ACTIVE}`, [tripId, b.seatId], client);
      if (taken) throw AppError.conflict('That seat is already taken. Refresh and choose an empty seat.');

      const fare = b.free ? 0 : b.fare;
      const booking = await one(
        `INSERT INTO bookings (trip_id, boarding_stop_id, dropping_stop_id, contact_name, contact_phone, channel, booked_by_agent_id,
                               subtotal, discount_amount, currency, notes, holder_cnic)
         VALUES ($1, $2, $3, $4, $5, 'on_road', $6, $7, 0, 'PKR', $8, $9) RETURNING id, pnr`,
        [tripId, from.id, to.id, b.name, b.phone, req.user.id, fare, b.free ? 'Road passenger, travelled free' : 'Road passenger', cnicDigits(b.cnic)],
        client,
      );
      // Seat rules (bus, bookable, side-by-side gender rule) are checked by the ticket triggers.
      const ticket = await one(
        `INSERT INTO tickets (booking_id, trip_id, seat_id, passenger_name, passenger_gender, passenger_phone, fare_amount, status, is_free, added_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'held', $8, $9) RETURNING id`,
        [booking.id, tripId, b.seatId, b.name, b.gender, b.phone, fare, b.free, req.user.id],
        client,
      );
      if (fare > 0) {
        await client.query(
          `INSERT INTO payments (booking_id, method, status, amount, currency, received_by, paid_at)
           VALUES ($1, 'cash', 'succeeded', $2, 'PKR', $3, now())`,
          [booking.id, fare, req.user.id],
        );
      }
      await client.query(`UPDATE bookings SET status = 'confirmed' WHERE id = $1`, [booking.id]);
      // Added on the bus, so already on board.
      await client.query(`UPDATE tickets SET status = 'boarded', boarded_at = now() WHERE id = $1 AND status = 'confirmed'`, [ticket.id]);
      await audit({ req, client, action: 'conductor.road_passenger', entityType: 'trip', entityId: tripId, newData: { ticketId: ticket.id, pnr: booking.pnr, from: from.city, to: to.city, fare, free: b.free } });
      return { ticketId: ticket.id, pnr: booking.pnr };
    });
    res.status(201).json({ data: out });
  },
);

router.post(
  '/tickets/:ticketId/no-show',
  validate({ params: z.object({ ticketId: uuid }).strict(), body: z.object({ note: text(2, 300) }).strict() }),
  async (req, res) => {
    const out = await withTransaction(async (client) => {
      const found = await one(`SELECT trip_id FROM tickets WHERE id = $1`, [req.valid.params.ticketId], client);
      if (!found) throw AppError.notFound('Passenger not found');
      // The trip first (the same lock as sales and voucher generation), then the ticket.
      const lock = await one(`SELECT id, status FROM trips WHERE id = $1 FOR UPDATE`, [found.tripId], client);
      const t = await one(`SELECT id, trip_id, status FROM tickets WHERE id = $1 FOR UPDATE`, [req.valid.params.ticketId], client);
      if (!t) throw AppError.notFound('Passenger not found');
      const loaded = await loadTrip(t.tripId, client);
      assertTripAccess(req.user, loaded.trip);
      // Once the bus has arrived the journey is over: the conductor can no longer change who travelled.
      // A manager or admin can still correct a mistake. (The fare of a no-show stays as income either way.)
      if (['arrived', 'cancelled'].includes(lock.status) && !MANAGER_ROLES.includes(req.user.role)) {
        throw AppError.unprocessable(`This trip is ${lock.status}. A manager or admin can still correct who travelled.`);
      }
      if (!['confirmed', 'boarded'].includes(t.status)) throw AppError.unprocessable('Only a paid passenger can be marked as not travelled.');
      // Only once the bus has left the passenger's terminal (its voucher is generated): before that they may still
      // come, and freeing the seat early would let it be sold under them. A manager or admin can still correct it.
      const stop = await boardingStopOf(t.id, client);
      if (!stop.hasLeft && !MANAGER_ROLES.includes(req.user.role)) {
        throw AppError.unprocessable(`This passenger boards at ${stop.city}. Mark them once the bus has left ${stop.city} (its voucher is generated).`);
      }
      await client.query(`UPDATE tickets SET status = 'no_show', no_show_note = $2 WHERE id = $1`, [t.id, req.valid.body.note]);
      await audit({ req, client, action: 'conductor.no_show', entityType: 'trip', entityId: t.tripId, newData: { ticketId: t.id, note: req.valid.body.note } });
      return { ticketId: t.id };
    });
    res.json({ data: out });
  },
);

/** Undo "did not travel": the passenger is on the bus after all. Only while their seat has not been sold again. */
router.post(
  '/tickets/:ticketId/travelled',
  validate({ params: z.object({ ticketId: uuid }).strict() }),
  async (req, res) => {
    const out = await withTransaction(async (client) => {
      const found = await one(`SELECT trip_id FROM tickets WHERE id = $1`, [req.valid.params.ticketId], client);
      if (!found) throw AppError.notFound('Passenger not found');
      // The same lock as sales, so the seat cannot be sold at a counter at the same moment.
      const lock = await one(`SELECT id, status FROM trips WHERE id = $1 FOR UPDATE`, [found.tripId], client);
      const t = await one(
        `SELECT tk.id, tk.trip_id, tk.seat_id, tk.status, tk.no_show_note, bk.status::text AS booking_status, ls.seat_number
         FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id JOIN layout_seats ls ON ls.id = tk.seat_id
         WHERE tk.id = $1 FOR UPDATE OF tk`,
        [req.valid.params.ticketId],
        client,
      );
      const loaded = await loadTrip(t.tripId, client);
      assertTripAccess(req.user, loaded.trip);
      if (['arrived', 'cancelled'].includes(lock.status) && !MANAGER_ROLES.includes(req.user.role)) {
        throw AppError.unprocessable(`This trip is ${lock.status}. A manager or admin can still correct who travelled.`);
      }
      if (t.status !== 'no_show') throw AppError.unprocessable('This passenger is not marked as "did not travel".');
      if (!['confirmed', 'completed'].includes(t.bookingStatus)) throw AppError.unprocessable(`This booking is ${t.bookingStatus}.`);
      const other = await one(
        `SELECT tk.passenger_name, s.name AS city
         FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id
         JOIN route_stops rs ON rs.id = bk.boarding_stop_id JOIN terminals tm ON tm.id = rs.terminal_id JOIN cities s ON s.id = tm.city_id
         WHERE tk.trip_id = $1 AND tk.seat_id = $2 AND tk.status IN ${ACTIVE}`,
        [t.tripId, t.seatId],
        client,
      );
      if (other) {
        throw AppError.conflict(`Seat ${t.seatNumber} has been sold again at ${other.city} to ${other.passengerName}. Sort the seats out on the bus; this cannot be undone here.`);
      }
      await client.query(`UPDATE tickets SET status = 'boarded', boarded_at = COALESCE(boarded_at, now()), no_show_note = NULL WHERE id = $1`, [t.id]);
      await audit({ req, client, action: 'conductor.travelled', entityType: 'trip', entityId: t.tripId, oldData: { ticketId: t.id, note: t.noShowNote }, newData: { ticketId: t.id, status: 'boarded' } });
      return { ticketId: t.id };
    });
    res.json({ data: out });
  },
);

/** Locks the trip (the same lock as sales), then the ticket; checks the conductor may change it. */
async function lockTicket(client, ticketId, user) {
  const found = await one(`SELECT trip_id FROM tickets WHERE id = $1`, [ticketId], client);
  if (!found) throw AppError.notFound('Passenger not found');
  const lock = await one(`SELECT id, status FROM trips WHERE id = $1 FOR UPDATE`, [found.tripId], client);
  const t = await one(
    `SELECT tk.id, tk.trip_id, tk.seat_id, tk.status::text AS status, tk.dropped_stop_id, bk.status::text AS booking_status,
            bk.boarding_stop_id, bk.dropping_stop_id, ls.seat_number
     FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id JOIN layout_seats ls ON ls.id = tk.seat_id
     WHERE tk.id = $1 FOR UPDATE OF tk`,
    [ticketId],
    client,
  );
  const loaded = await loadTrip(t.tripId, client);
  assertTripAccess(user, loaded.trip);
  if (['arrived', 'cancelled'].includes(lock.status) && !MANAGER_ROLES.includes(user.role)) {
    throw AppError.unprocessable(`This trip is ${lock.status}. A manager or admin can still correct who travelled.`);
  }
  return { t, stops: loaded.stops };
}

/** Who has the seat now (another passenger), with where they boarded; null when it is free. */
async function seatTakenBy(client, tripId, seatId) {
  return one(
    `SELECT tk.passenger_name, s.name AS city
     FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id
     JOIN route_stops rs ON rs.id = bk.boarding_stop_id JOIN terminals tm ON tm.id = rs.terminal_id JOIN cities s ON s.id = tm.city_id
     WHERE tk.trip_id = $1 AND tk.seat_id = $2 AND tk.status IN ${ACTIVE}`,
    [tripId, seatId],
    client,
  );
}

/** Got off at a qasba: the seat is free for road passengers and the terminals ahead. The fare stays paid. */
router.post(
  '/tickets/:ticketId/got-off',
  validate({ params: z.object({ ticketId: uuid }).strict(), body: z.object({ stopId: intId }).strict() }),
  async (req, res) => {
    const out = await withTransaction(async (client) => {
      const { t, stops } = await lockTicket(client, req.valid.params.ticketId, req.user);
      if (t.status !== 'boarded') throw AppError.unprocessable('Only a passenger on the bus can be marked as got off.');
      const order = (id) => stops.find((s) => s.id === id)?.stopOrder;
      const stop = stops.find((s) => s.id === req.valid.body.stopId);
      if (!stop || !stop.isStopOnly) throw AppError.badRequest('Choose a qasba (stop-only town) on this route. At a terminal, passengers get off as usual.');
      if (!(stop.stopOrder > order(t.boardingStopId) && stop.stopOrder <= order(t.droppingStopId))) {
        throw AppError.badRequest(`${stop.city} is not on this passenger's journey.`);
      }
      await client.query(`UPDATE tickets SET status = 'dropped_off', dropped_at = now(), dropped_stop_id = $2 WHERE id = $1`, [t.id, stop.id]);
      await audit({ req, client, action: 'conductor.got_off', entityType: 'trip', entityId: t.tripId, newData: { ticketId: t.id, seat: t.seatNumber, at: stop.city } });
      return { ticketId: t.id, at: stop.city };
    });
    res.json({ data: out });
  },
);

/** Undo "got off": the passenger is on the bus. Only while their seat has not been sold again. */
router.post(
  '/tickets/:ticketId/back-on',
  validate({ params: z.object({ ticketId: uuid }).strict() }),
  async (req, res) => {
    const out = await withTransaction(async (client) => {
      const { t, stops } = await lockTicket(client, req.valid.params.ticketId, req.user);
      if (t.status !== 'dropped_off') throw AppError.unprocessable('This passenger is not marked as got off.');
      if (!['confirmed', 'completed'].includes(t.bookingStatus)) throw AppError.unprocessable(`This booking is ${t.bookingStatus}.`);
      const other = await seatTakenBy(client, t.tripId, t.seatId);
      if (other) {
        throw AppError.conflict(`Seat ${t.seatNumber} has been sold again at ${other.city} to ${other.passengerName}. Sort the seats out on the bus; this cannot be undone here.`);
      }
      await client.query(`UPDATE tickets SET status = 'boarded', dropped_at = NULL, dropped_stop_id = NULL WHERE id = $1`, [t.id]);
      const at = stops.find((s) => s.id === t.droppedStopId)?.city ?? null;
      await audit({ req, client, action: 'conductor.back_on', entityType: 'trip', entityId: t.tripId, oldData: { ticketId: t.id, at }, newData: { ticketId: t.id, status: 'boarded' } });
      return { ticketId: t.id };
    });
    res.json({ data: out });
  },
);

/** The passenger's boarding terminal, and whether the bus has left it (its voucher is generated). */
async function boardingStopOf(ticketId, client) {
  return one(
    `SELECT c.name AS city,
            EXISTS (SELECT 1 FROM trip_vouchers v WHERE v.trip_id = tk.trip_id AND v.boarding_stop_id = bk.boarding_stop_id
                    AND v.status IN ('generated', 'replaced')) AS has_left
     FROM tickets tk JOIN bookings bk ON bk.id = tk.booking_id
     JOIN route_stops rs ON rs.id = bk.boarding_stop_id JOIN terminals tm ON tm.id = rs.terminal_id JOIN cities c ON c.id = tm.city_id
     WHERE tk.id = $1`,
    [ticketId],
    client,
  );
}

/** Extra load paid on the bus: an LD slip on the passenger's booking (the cash stays with the conductor). */
router.post(
  '/tickets/:ticketId/load-slips',
  validate({ params: z.object({ ticketId: uuid }).strict(), body: z.object(slipBody).strict() }),
  async (req, res) => {
    const out = await withTransaction(async (client) => {
      const s = await addConductorSlip(client, { ticketId: req.valid.params.ticketId, ...req.valid.body, user: req.user });
      await audit({ req, client, action: 'load_slip.add', entityType: 'load_slip', entityId: s.slipNo, newData: { ...req.valid.body, ticketId: req.valid.params.ticketId, takenBy: 'conductor' } });
      return s;
    });
    res.status(201).json({ data: out });
  },
);

export default router;
