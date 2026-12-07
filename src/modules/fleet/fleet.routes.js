import { Router } from 'express';
import { z } from 'zod';
import { query, one, withTransaction } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth, requireRole, ADMIN_ROLES, STAFF_ROLES } from '../../middleware/auth.js';
import { AppError } from '../../utils/AppError.js';
import { audit } from '../../utils/audit.js';
import { buildUpdate } from '../../utils/sql.js';
import { assertUnused, describeUsage, usageOf } from '../../utils/safeDelete.js';
import { confirmedSql } from '../trips/busConfirm.js';
import { cargoListsReady } from '../cargo/cargo.lists.js';
import { busClass, cnic, idParam, intId, isoDate, personName, phone, text } from '../../utils/schemas.js';

const router = Router();
const admin = [requireAuth, requireRole(...ADMIN_ROLES)];
const staff = [requireAuth, requireRole(...STAFF_ROLES)];

// ======================= Seat layouts =======================
const seatSchema = z
  .object({
    seatNumber: z.string().trim().regex(/^[A-Za-z0-9]{1,6}$/),
    rowNo: z.number().int().min(1).max(30),
    colNo: z.number().int().min(1).max(8),
    deck: z.number().int().min(1).max(2).default(1),
    kind: z.enum(['standard', 'window', 'aisle', 'sleeper', 'driver', 'blocked']).default('standard'),
    isBookable: z.boolean().default(true),
  })
  .strict();

const layoutSchema = z
  .object({
    name: text(3, 80),
    rowCount: z.number().int().min(1).max(30),
    colCount: z.number().int().min(1).max(8),
    decks: z.number().int().min(1).max(2).default(1),
    seats: z.array(seatSchema).min(1).max(120),
  })
  .strict()
  .superRefine((l, ctx) => {
    const nums = new Set();
    const pos = new Set();
    for (const s of l.seats) {
      if (nums.has(s.seatNumber)) ctx.addIssue({ code: 'custom', message: `Duplicate seat number ${s.seatNumber}` });
      const p = `${s.deck}-${s.rowNo}-${s.colNo}`;
      if (pos.has(p)) ctx.addIssue({ code: 'custom', message: `Two seats share position ${p}` });
      if (s.rowNo > l.rowCount || s.colNo > l.colCount || s.deck > l.decks) {
        ctx.addIssue({ code: 'custom', message: `Seat ${s.seatNumber} is outside the layout grid` });
      }
      nums.add(s.seatNumber);
      pos.add(p);
    }
  });

router.get('/layouts', ...staff, async (_req, res) => {
  const { rows } = await query(`SELECT * FROM seat_layouts ORDER BY name`);
  res.json({ data: rows });
});

router.get('/layouts/:id', ...staff, validate({ params: idParam }), async (req, res) => {
  const layout = await one(`SELECT * FROM seat_layouts WHERE id = $1`, [req.valid.params.id]);
  if (!layout) throw AppError.notFound('Layout not found');
  const { rows: seats } = await query(
    `SELECT id, seat_number, row_no, col_no, deck, kind, is_bookable
     FROM layout_seats WHERE layout_id = $1 ORDER BY deck, row_no, col_no`,
    [layout.id],
  );
  res.json({ data: { ...layout, seats } });
});

router.post('/layouts', ...admin, validate({ body: layoutSchema }), async (req, res) => {
  const b = req.valid.body;
  const layout = await withTransaction(async (client) => {
    const l = await one(
      `INSERT INTO seat_layouts (name, total_seats, row_count, col_count, decks) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [b.name, b.seats.length, b.rowCount, b.colCount, b.decks],
      client,
    );
    for (const s of b.seats) {
      await client.query(
        `INSERT INTO layout_seats (layout_id, seat_number, row_no, col_no, deck, kind, is_bookable)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [l.id, s.seatNumber, s.rowNo, s.colNo, s.deck, s.kind, s.isBookable && !['driver', 'blocked'].includes(s.kind)],
      );
    }
    return l;
  });
  res.status(201).json({ data: layout });
});

/** Make an individual seat bookable or not (layout geometry is immutable). */
router.patch(
  '/layouts/:id/seats/:seatId',
  ...admin,
  validate({
    params: z.object({ id: intId, seatId: intId }).strict(),
    body: z.object({ isBookable: z.boolean() }).strict(),
  }),
  async (req, res) => {
    const { setSql, values } = buildUpdate(req.valid.body, { isBookable: 'is_bookable' }, 3);
    const seat = await one(
      `UPDATE layout_seats SET ${setSql} WHERE id = $2 AND layout_id = $1 RETURNING *`,
      [req.valid.params.id, req.valid.params.seatId, ...values],
    );
    if (!seat) throw AppError.notFound('Seat not found');
    res.json({ data: seat });
  },
);

// ======================= Buses =======================
const amenity = z.enum(['ac', 'wifi', 'charging', 'snacks', 'lcd', 'washroom', 'blanket', 'water', 'gps']);

const busSchema = z
  .object({
    registrationNo: z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{3,20}$/),
    // Fleet numbers are no longer used (2026-12-07): still accepted from an admin tab opened before the update, then ignored.
    fleetNo: z.string().max(40).optional(),
    ownership: z.enum(['owned', 'commissioned']).optional(),
    layoutId: intId,
    busClass,
    make: text(1, 60).optional(),
    model: text(1, 60).optional(),
    manufactureYear: z.number().int().min(1980).max(2100).optional(),
    amenities: z.array(amenity).max(20).default([]),
    hasHostess: z.boolean().optional(), // off-route "Daily hostess" applies only to these buses
    isActive: z.boolean().optional(),
  })
  .strict();

const BUS_COLS = {
  registrationNo: 'registration_no',
  ownership: 'ownership',
  layoutId: 'layout_id',
  busClass: 'bus_class',
  make: 'make',
  model: 'model',
  manufactureYear: 'manufacture_year',
  amenities: 'amenities',
  hasHostess: 'has_hostess',
  isActive: 'is_active',
};

router.get('/buses', ...staff, async (_req, res) => {
  const { rows } = await query(
    `SELECT b.*, l.name AS layout_name, l.total_seats FROM buses b JOIN seat_layouts l ON l.id = b.layout_id ORDER BY b.id`,
  );
  res.json({ data: rows });
});

router.post('/buses', ...admin, validate({ body: busSchema }), async (req, res) => {
  const b = req.valid.body;
  const bus = await one(
    `INSERT INTO buses (registration_no, ownership, layout_id, bus_class, make, model, manufacture_year, amenities, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, COALESCE($9, TRUE)) RETURNING *`,
    [b.registrationNo, b.ownership ?? 'owned', b.layoutId, b.busClass, b.make ?? null, b.model ?? null,
      b.manufactureYear ?? null, JSON.stringify([...new Set(b.amenities)]), b.isActive ?? null],
  );
  // Separate statement: has_hostess only exists after db/migrations/2026-11-07-round-trip-reports.sql.
  if (b.hasHostess !== undefined) {
    Object.assign(bus, await one(`UPDATE buses SET has_hostess = $2 WHERE id = $1 RETURNING has_hostess`, [bus.id, b.hasHostess]));
  }
  res.status(201).json({ data: bus });
});

router.patch('/buses/:id', ...admin, validate({ params: idParam, body: busSchema.partial() }), async (req, res) => {
  const body = { ...req.valid.body }; // fleetNo, if sent, is not in BUS_COLS: ignored
  if (body.amenities) body.amenities = JSON.stringify([...new Set(body.amenities)]);
  if (body.layoutId !== undefined) {
    const future = await one(
      `SELECT EXISTS (SELECT 1 FROM trips t JOIN tickets tk ON tk.trip_id = t.id
                      WHERE t.bus_id = $1 AND t.departure_at > now()
                        AND tk.status IN ('held','reserved','confirmed')) AS x`,
      [req.valid.params.id],
    );
    if (future.x) throw AppError.conflict('Cannot change layout while future trips on this bus have bookings');
  }
  const { setSql, values } = buildUpdate(body, BUS_COLS, 2);
  const bus = await one(`UPDATE buses SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]);
  if (!bus) throw AppError.notFound('Bus not found');
  res.json({ data: bus });
});

/**
 * Where a bus is used, for the Buses page when Delete is refused. Read only.
 * Schedules and upcoming trips can be moved to another bus (then Delete works); anything else is history
 * (past or cancelled trips, reports, vouchers), which keeps the bus: it is taken out of service instead.
 */
router.get('/buses/:id/usage', ...admin, validate({ params: idParam }), async (req, res) => {
  const id = req.valid.params.id;
  const bus = await one(`SELECT id FROM buses WHERE id = $1`, [id]);
  if (!bus) throw AppError.notFound('Bus not found');
  const UPCOMING = `t.bus_id = $1 AND t.departure_at > now() AND t.status NOT IN ('cancelled', 'departed', 'arrived')`;
  const [usage, schedules, upcoming, upcomingTotal] = await Promise.all([
    usageOf(undefined, 'buses', id),
    query(
      `SELECT s.id, r.name AS route_name, to_char(s.departure_time, 'HH24:MI') AS departure_time, s.days_of_week, s.is_active
       FROM schedules s JOIN routes r ON r.id = s.route_id WHERE s.default_bus_id = $1 ORDER BY r.name, s.departure_time`,
      [id],
    ),
    query(
      `SELECT t.id, r.name AS route_name, t.departure_at, t.status::text AS status,
              (t.departure_at AT TIME ZONE 'Asia/Karachi')::date::text AS day,
              (SELECT count(*) FROM tickets tk WHERE tk.trip_id = t.id AND tk.status IN ('held', 'reserved', 'confirmed', 'boarded'))::int AS seats_sold
       FROM trips t JOIN routes r ON r.id = t.route_id WHERE ${UPCOMING} ORDER BY t.departure_at LIMIT 50`,
      [id],
    ),
    one(`SELECT count(*)::int AS n FROM trips t WHERE ${UPCOMING}`, [id]),
  ]);
  // History: everything Delete counts, less the schedules and upcoming trips listed above.
  const history = usage
    .filter((u) => u.table !== 'schedules')
    .map((u) => (u.table === 'trips' ? { ...u, label: 'past or cancelled trips', count: u.count - upcomingTotal.n } : u))
    .filter((u) => u.count > 0);
  res.json({
    data: {
      canDelete: usage.length === 0,
      schedules: schedules.rows,
      upcomingTrips: upcoming.rows,
      upcomingTotal: upcomingTotal.n,
      history: history.length ? describeUsage(history) : '',
    },
  });
});

/**
 * Replace a bus on its upcoming trips (and, by default, its schedules) in one go, so it can be deleted or taken out
 * of service. The same rules as changing one trip's bus (Trips & boarding -> Bus & crew):
 *  - the new bus is active and has the same seat layout and class (passengers keep their seats, fares stay right);
 *  - a trip keeps its planned / confirmed state; a confirmed trip is skipped if the new bus is on another confirmed
 *    trip at that time;
 *  - a trip with a terminal voucher is skipped: the voucher carries the bus (Vouchers -> Replace (bus swap)).
 * Past, departed and cancelled trips keep the old bus (history). All or nothing.
 */
router.post(
  '/buses/:id/replace',
  ...admin,
  validate({ params: idParam, body: z.object({ newBusId: intId, schedules: z.boolean().default(true) }).strict() }),
  async (req, res) => {
    const oldId = req.valid.params.id;
    const { newBusId, schedules } = req.valid.body;
    if (newBusId === oldId) throw AppError.badRequest('Choose a different bus');
    const result = await withTransaction(async (client) => {
      // Both buses locked (lower id first), so two replaces or a trip's Bus & crew can't cross this one.
      const { rows: locked } = await query(
        `SELECT id, registration_no, layout_id, bus_class, is_active FROM buses WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`,
        [[oldId, newBusId]],
        client,
      );
      const oldBus = locked.find((b) => b.id === oldId);
      const newBus = locked.find((b) => b.id === newBusId);
      if (!oldBus) throw AppError.notFound('Bus not found');
      if (!newBus || !newBus.isActive) throw AppError.badRequest('The replacement bus was not found or is not active');
      if (newBus.layoutId !== oldBus.layoutId || newBus.busClass !== oldBus.busClass) {
        throw AppError.conflict('The replacement bus must have the same seat layout and class');
      }
      const confirmed = await confirmedSql('t', client);
      const { rows: trips } = await query(
        `SELECT t.id, t.departure_at, t.arrival_at, r.name AS route_name, ${confirmed} AS confirmed,
                EXISTS (SELECT 1 FROM trip_vouchers v WHERE v.trip_id = t.id AND v.status = 'generated') AS has_voucher
         FROM trips t JOIN routes r ON r.id = t.route_id
         WHERE t.bus_id = $1 AND t.departure_at > now() AND t.status NOT IN ('cancelled', 'departed', 'arrived')
         ORDER BY t.departure_at
         FOR UPDATE OF t`,
        [oldId],
        client,
      );
      const moved = [];
      const skipped = [];
      for (const t of trips) {
        const info = { id: t.id, departureAt: t.departureAt, routeName: t.routeName };
        if (t.hasVoucher) {
          skipped.push({ ...info, reason: 'It has a terminal voucher: change its bus with Bus & crew, then Replace (bus swap) in Vouchers.' });
          continue;
        }
        if (t.confirmed) {
          const clash = await one(
            `SELECT t.id FROM trips t
             WHERE t.bus_id = $1 AND t.status NOT IN ('cancelled', 'arrived') AND ${confirmed}
               AND tstzrange(t.departure_at, t.arrival_at) && tstzrange($2::timestamptz, $3::timestamptz)
             LIMIT 1`,
            [newBusId, t.departureAt, t.arrivalAt],
            client,
          );
          if (clash) {
            skipped.push({ ...info, reason: `Bus ${newBus.registrationNo} is already confirmed on trip ${clash.id} at that time.` });
            continue;
          }
        }
        moved.push(t.id);
      }
      if (moved.length) {
        await client.query(`UPDATE trips SET bus_id = $2 WHERE id = ANY($1::bigint[])`, [moved, newBusId]);
        // An open cargo list shows the bus it was started on: it follows the trip to the new bus.
        if (await cargoListsReady(client)) {
          await client.query(`UPDATE cargo_lists SET bus_no = $2 WHERE trip_id = ANY($1::bigint[]) AND status = 'open'`, [moved, newBus.registrationNo]);
        }
        for (const id of moved) {
          await audit({ req, client, action: 'trip.assignment', entityType: 'trip', entityId: id, oldData: { busId: oldId }, newData: { busId: newBusId, via: 'bus replace' } });
        }
      }
      let schedulesChanged = 0;
      if (schedules) {
        schedulesChanged = (await client.query(`UPDATE schedules SET default_bus_id = $2 WHERE default_bus_id = $1`, [oldId, newBusId])).rowCount;
      }
      await audit({
        req, client, action: 'bus.replace', entityType: 'bus', entityId: oldId,
        newData: { from: oldBus.registrationNo, to: newBus.registrationNo, trips: moved.length, skipped: skipped.length, schedules: schedulesChanged },
      });
      return { moved: moved.length, skipped, schedulesChanged, newBusNo: newBus.registrationNo };
    });
    res.json({ data: result });
  },
);

/** Only a bus that never ran a trip or sat on a schedule (one added by mistake). Otherwise: untick Active. */
router.delete('/buses/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  await withTransaction(async (client) => {
    const bus = await one(`SELECT * FROM buses WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!bus) throw AppError.notFound('Bus not found');
    await assertUnused(client, 'buses', bus.id, { what: `Bus ${bus.registrationNo}`, instead: 'Untick "Active" in Edit to take it out of service instead.' });
    await client.query(`DELETE FROM buses WHERE id = $1`, [bus.id]);
    await audit({ req, client, action: 'bus.delete', entityType: 'bus', entityId: bus.id, oldData: bus });
  });
  res.status(204).end();
});

/** A driver or conductor that comes from an employee record is removed with the employee (Employees page). */
const fromEmployee = (kind) =>
  AppError.conflict(`This ${kind} comes from an employee record. Delete the employee, or mark them as left, on the Employees page.`);

// ======================= Drivers =======================
const driverSchema = z
  .object({
    fullName: personName,
    phone,
    cnic: cnic.optional(),
    licenseNo: z.string().trim().toUpperCase().regex(/^[A-Z0-9/-]{4,40}$/),
    licenseExpiry: isoDate,
    isActive: z.boolean().optional(),
  })
  .strict();

const DRIVER_COLS = {
  fullName: 'full_name',
  phone: 'phone',
  cnic: 'cnic',
  licenseNo: 'license_no',
  licenseExpiry: 'license_expiry',
  isActive: 'is_active',
};

router.get('/drivers', ...staff, async (_req, res) => {
  const { rows } = await query(
    `SELECT *, (license_expiry < CURRENT_DATE) AS license_expired FROM drivers ORDER BY full_name`,
  );
  res.json({ data: rows });
});

router.post('/drivers', ...admin, validate({ body: driverSchema }), async (req, res) => {
  const d = req.valid.body;
  const driver = await one(
    `INSERT INTO drivers (full_name, phone, cnic, license_no, license_expiry, is_active)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, TRUE)) RETURNING *`,
    [d.fullName, d.phone, d.cnic ?? null, d.licenseNo, d.licenseExpiry, d.isActive ?? null],
  );
  res.status(201).json({ data: driver });
});

router.patch('/drivers/:id', ...admin, validate({ params: idParam, body: driverSchema.partial() }), async (req, res) => {
  const { setSql, values } = buildUpdate(req.valid.body, DRIVER_COLS, 2);
  const driver = await one(`UPDATE drivers SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]);
  if (!driver) throw AppError.notFound('Driver not found');
  res.json({ data: driver });
});

router.delete('/drivers/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  await withTransaction(async (client) => {
    const d = await one(`SELECT * FROM drivers WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!d) throw AppError.notFound('Driver not found');
    if (d.employeeId) throw fromEmployee('driver');
    await assertUnused(client, 'drivers', d.id, { what: `Driver ${d.fullName}`, instead: 'Untick "Active" in Edit instead.' });
    await client.query(`DELETE FROM drivers WHERE id = $1`, [d.id]);
    await audit({ req, client, action: 'driver.delete', entityType: 'driver', entityId: d.id, oldData: d });
  });
  res.status(204).end();
});

// ======================= Conductors (with an optional login account) =======================
const conductorSchema = z
  .object({
    fullName: personName,
    phone,
    cnic: cnic.optional(),
    userId: z.string().uuid().nullable().optional(), // the conductor's login (an account with the Conductor role)
    isActive: z.boolean().optional(),
  })
  .strict();

const CONDUCTOR_COLS = { fullName: 'full_name', phone: 'phone', cnic: 'cnic', userId: 'user_id', isActive: 'is_active' };

async function assertConductorLogin(userId) {
  if (!userId) return;
  const u = await one(`SELECT role FROM users WHERE id = $1`, [userId]);
  if (!u) throw AppError.badRequest('Login account not found');
  if (u.role !== 'conductor') throw AppError.unprocessable('Give that account the Conductor role first (Users & staff).');
}

const uniqueConductor = (err) => {
  if (err.code === '23505') throw AppError.conflict('Another conductor already has this CNIC or login account.');
  throw err;
};

router.get('/conductors', ...staff, async (_req, res) => {
  const { rows } = await query(
    `SELECT c.*, u.email AS login_email, u.full_name AS login_name FROM conductors c
     LEFT JOIN users u ON u.id = c.user_id ORDER BY c.full_name`,
  );
  res.json({ data: rows });
});

router.post('/conductors', ...admin, validate({ body: conductorSchema }), async (req, res) => {
  const c = req.valid.body;
  await assertConductorLogin(c.userId);
  const row = await one(
    `INSERT INTO conductors (full_name, phone, cnic, user_id, is_active) VALUES ($1, $2, $3, $4, COALESCE($5, TRUE)) RETURNING *`,
    [c.fullName, c.phone, c.cnic ?? null, c.userId ?? null, c.isActive ?? null],
  ).catch(uniqueConductor);
  await audit({ req, action: 'conductor.create', entityType: 'conductor', entityId: row.id, newData: row });
  res.status(201).json({ data: row });
});

router.patch('/conductors/:id', ...admin, validate({ params: idParam, body: conductorSchema.partial() }), async (req, res) => {
  if (req.valid.body.userId) await assertConductorLogin(req.valid.body.userId);
  const before = await one(`SELECT * FROM conductors WHERE id = $1`, [req.valid.params.id]);
  if (!before) throw AppError.notFound('Conductor not found');
  const { setSql, values } = buildUpdate(req.valid.body, CONDUCTOR_COLS, 2);
  const row = await one(`UPDATE conductors SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]).catch(uniqueConductor);
  await audit({ req, action: 'conductor.update', entityType: 'conductor', entityId: row.id, oldData: before, newData: req.valid.body });
  res.json({ data: row });
});

router.delete('/conductors/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  await withTransaction(async (client) => {
    const c = await one(`SELECT * FROM conductors WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!c) throw AppError.notFound('Conductor not found');
    if (c.employeeId) throw fromEmployee('conductor');
    await assertUnused(client, 'conductors', c.id, { what: `Conductor ${c.fullName}`, instead: 'Untick "Active" in Edit instead.' });
    await client.query(`DELETE FROM conductors WHERE id = $1`, [c.id]);
    await audit({ req, client, action: 'conductor.delete', entityType: 'conductor', entityId: c.id, oldData: c });
  });
  res.status(204).end();
});

// ======================= Staff directory (people who work but do not sign in) =======================
const JOBS = ['cleaner', 'loader', 'helper', 'guard', 'other'];
const staffMemberSchema = z
  .object({
    fullName: personName,
    phone: phone.optional(),
    cnic: cnic.optional(),
    job: z.enum(JOBS),
    terminalId: intId.nullable().optional(),
    notes: text(1, 300).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const STAFF_MEMBER_COLS = {
  fullName: 'full_name', phone: 'phone', cnic: 'cnic', job: 'job', terminalId: 'terminal_id', notes: 'notes', isActive: 'is_active',
};

router.get('/staff-directory', ...staff, async (_req, res) => {
  const { rows } = await query(
    `SELECT s.*, c.name || ' · ' || t.name AS terminal_name FROM staff_directory s
     LEFT JOIN terminals t ON t.id = s.terminal_id LEFT JOIN cities c ON c.id = t.city_id
     ORDER BY s.is_active DESC, s.full_name`,
  );
  res.json({ data: rows });
});

router.post('/staff-directory', ...admin, validate({ body: staffMemberSchema }), async (req, res) => {
  const s = req.valid.body;
  const row = await one(
    `INSERT INTO staff_directory (full_name, phone, cnic, job, terminal_id, notes, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, TRUE)) RETURNING *`,
    [s.fullName, s.phone ?? null, s.cnic ?? null, s.job, s.terminalId ?? null, s.notes ?? null, s.isActive ?? null],
  );
  await audit({ req, action: 'staff_member.create', entityType: 'staff_member', entityId: row.id, newData: row });
  res.status(201).json({ data: row });
});

router.patch('/staff-directory/:id', ...admin, validate({ params: idParam, body: staffMemberSchema.partial() }), async (req, res) => {
  const { setSql, values } = buildUpdate(req.valid.body, STAFF_MEMBER_COLS, 2);
  const row = await one(`UPDATE staff_directory SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]);
  if (!row) throw AppError.notFound('Not found');
  await audit({ req, action: 'staff_member.update', entityType: 'staff_member', entityId: row.id, newData: req.valid.body });
  res.json({ data: row });
});

export default router;
