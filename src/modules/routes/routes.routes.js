import { Router } from 'express';
import { z } from 'zod';
import { query, one, withTransaction } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth, requireRole, ADMIN_ROLES } from '../../middleware/auth.js';
import { AppError } from '../../utils/AppError.js';
import { buildUpdate } from '../../utils/sql.js';
import { audit } from '../../utils/audit.js';
import { assertUnused } from '../../utils/safeDelete.js';
import { busClass, idParam, intId, isoDate, text, time } from '../../utils/schemas.js';

const router = Router();
const admin = [requireAuth, requireRole(...ADMIN_ROLES)];

export async function getRouteWithStops(id, client) {
  const route = await one(
    `SELECT r.*, ot.name AS origin_terminal, dt.name AS destination_terminal
     FROM routes r
     JOIN terminals ot ON ot.id = r.origin_terminal_id
     JOIN terminals dt ON dt.id = r.destination_terminal_id
     WHERE r.id = $1`,
    [id],
    client,
  );
  if (!route) return null;
  const { rows: stops } = await query(
    `SELECT rs.id, rs.terminal_id, t.name AS terminal_name, c.name AS city_name, rs.stop_order,
            rs.minutes_from_origin, rs.stay_minutes, rs.km_from_origin, rs.is_boarding_point, rs.is_dropping_point
     FROM route_stops rs
     JOIN terminals t ON t.id = rs.terminal_id
     JOIN cities c ON c.id = t.city_id
     WHERE rs.route_id = $1 ORDER BY rs.stop_order`,
    [id],
    client,
  );
  return { ...route, stops };
}

router.get('/', async (_req, res) => {
  const { rows } = await query(
    `SELECT r.id, r.code, r.name, r.distance_km, r.est_duration_minutes,
            oc.name AS origin_city, dc.name AS destination_city
     FROM routes r
     JOIN terminals ot ON ot.id = r.origin_terminal_id JOIN cities oc ON oc.id = ot.city_id
     JOIN terminals dt ON dt.id = r.destination_terminal_id JOIN cities dc ON dc.id = dt.city_id
     WHERE r.is_active ORDER BY r.name`,
  );
  res.json({ data: rows });
});

router.get('/:id', validate({ params: idParam }), async (req, res) => {
  const route = await getRouteWithStops(req.valid.params.id);
  if (!route || !route.isActive) throw AppError.notFound('Route not found');
  res.json({ data: route });
});

// minutesFromOrigin: when the bus LEAVES the stop (boarding). stayMinutes: how long it waits there, so it arrives
// stayMinutes earlier (dropping). The first and last stops have no stay.
const stopSchema = z
  .object({
    terminalId: intId,
    minutesFromOrigin: z.number().int().min(0).max(5000),
    stayMinutes: z.number().int().min(0).max(600).default(0),
    kmFromOrigin: z.number().min(0).max(5000).default(0),
    isBoardingPoint: z.boolean().default(true),
    isDroppingPoint: z.boolean().default(true),
  })
  .strict();

const stopsArray = z
  .array(stopSchema)
  .min(2, 'A route needs at least an origin and a destination stop')
  .max(30)
  .superRefine((stops, ctx) => {
    const ids = new Set(stops.map((s) => s.terminalId));
    if (ids.size !== stops.length) ctx.addIssue({ code: 'custom', message: 'A terminal can appear only once per route' });
    if (stops[0].minutesFromOrigin !== 0) ctx.addIssue({ code: 'custom', message: 'First stop must have minutesFromOrigin = 0' });
    if (stops[0].stayMinutes || stops[stops.length - 1].stayMinutes) {
      ctx.addIssue({ code: 'custom', message: 'The first and last stops have no stay time' });
    }
    for (let i = 1; i < stops.length; i++) {
      // It must arrive after it left the stop before: a travel time of at least one minute.
      if (stops[i].minutesFromOrigin - stops[i].stayMinutes <= stops[i - 1].minutesFromOrigin) {
        ctx.addIssue({ code: 'custom', message: `Stop ${i + 1}: the travel time from the stop before must be more than 0` });
        break;
      }
    }
  });

/**
 * Qasbas (stop-only towns) on a route: never the first or last stop (a route starts and ends at a terminal), and
 * passengers only get off there (no counter, so no tickets sold from it; the conductor adds road passengers).
 * Sets those stops to Boards = no, Drops = yes in place. Throws when a qasba is first or last.
 */
export async function applyQasbaRules(client, stops) {
  const { rows } = await query(
    `SELECT t.id, c.name AS city FROM terminals t JOIN cities c ON c.id = t.city_id WHERE t.id = ANY ($1::int[]) AND t.is_stop_only`,
    [stops.map((s) => s.terminalId)],
    client,
  );
  const qasba = new Map(rows.map((r) => [r.id, r.city]));
  for (const end of [stops[0], stops[stops.length - 1]]) {
    if (qasba.has(end.terminalId)) {
      const msg = `${qasba.get(end.terminalId)} is a stop-only town (qasba): a route starts and ends at a terminal.`;
      throw AppError.badRequest(msg, [{ field: 'stops', message: msg }]);
    }
  }
  for (const s of stops) {
    if (qasba.has(s.terminalId)) {
      s.isBoardingPoint = false;
      s.isDroppingPoint = true;
    }
  }
}

async function replaceStops(client, routeId, stops) {
  await client.query(`DELETE FROM route_stops WHERE route_id = $1`, [routeId]);
  for (const [i, s] of stops.entries()) {
    await client.query(
      `INSERT INTO route_stops (route_id, terminal_id, stop_order, minutes_from_origin, stay_minutes, km_from_origin,
                                is_boarding_point, is_dropping_point)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [routeId, s.terminalId, i + 1, s.minutesFromOrigin, s.stayMinutes, s.kmFromOrigin, s.isBoardingPoint, s.isDroppingPoint],
    );
  }
}

// Departure times made into schedules together with a new route (the "Also create schedules" part of the form).
const routeSchedulesSchema = z
  .object({
    times: z.array(time).min(1).max(24).transform((t) => [...new Set(t)].sort()),
    busClass,
    defaultBusId: intId.nullable().optional(),
    daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((d) => [...new Set(d)].sort()).optional(),
    effectiveFrom: isoDate.optional(),
  })
  .strict();

/** Inserts one schedule per departure time on route `routeId` (New route, and Add schedules on a saved route). */
async function insertSchedules(client, routeId, s) {
  const made = [];
  for (const t of s.times) {
    made.push(
      await one(
        `INSERT INTO schedules (route_id, departure_time, bus_class, default_bus_id, days_of_week, effective_from)
         VALUES ($1, $2, $3, $4, COALESCE($5::smallint[], '{1,2,3,4,5,6,7}'), COALESCE($6::date, CURRENT_DATE))
         RETURNING *`,
        [routeId, t, s.busClass, s.defaultBusId ?? null, s.daysOfWeek ?? null, s.effectiveFrom ?? null],
        client,
      ),
    );
  }
  return made;
}

const routeSchema = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/),
    name: text(3, 150),
    distanceKm: z.number().positive().max(5000).optional(),
    stops: stopsArray,
    schedules: routeSchedulesSchema.optional(),
    // "Also create the return route": the same stops the other way, made in the same go (both or neither). The
    // form works the reversed stops out; they get the same checks as any route. Schedules are for the outbound only.
    returnRoute: z
      .object({
        code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,20}$/),
        name: text(3, 150),
        distanceKm: z.number().positive().max(5000).optional(),
        stops: stopsArray,
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.returnRoute && b.returnRoute.code === b.code) {
      ctx.addIssue({ code: 'custom', path: ['returnRoute', 'code'], message: 'The return route needs its own code' });
    }
  });

router.post('/', ...admin, validate({ body: routeSchema }), async (req, res) => {
  const b = req.valid.body;
  const { route, schedules, returnRoute } = await withTransaction(async (client) => {
    const insertRoute = async (x) => {
      await applyQasbaRules(client, x.stops);
      const taken = await one(`SELECT id FROM routes WHERE code = $1`, [x.code], client);
      if (taken) throw AppError.conflict(`Route code ${x.code} is already used. Choose another code.`);
      const end = x.stops[x.stops.length - 1];
      const row = await one(
        `INSERT INTO routes (code, name, origin_terminal_id, destination_terminal_id, distance_km, est_duration_minutes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [x.code, x.name, x.stops[0].terminalId, end.terminalId, x.distanceKm ?? null, end.minutesFromOrigin],
        client,
      );
      await replaceStops(client, row.id, x.stops);
      return row;
    };
    const r = await insertRoute(b);
    const back = b.returnRoute ? await insertRoute(b.returnRoute) : null;
    // The route and its schedules are made together: both or neither.
    const made = b.schedules ? await insertSchedules(client, r.id, b.schedules) : [];
    return {
      route: await getRouteWithStops(r.id, client),
      schedules: made,
      returnRoute: back ? await getRouteWithStops(back.id, client) : null,
    };
  });
  const { returnRoute: backBody, ...outBody } = b;
  await audit({ req, action: 'route.create', entityType: 'route', entityId: route.id, newData: outBody });
  if (returnRoute) {
    await audit({ req, action: 'route.create', entityType: 'route', entityId: returnRoute.id, newData: { ...backBody, returnOf: route.code } });
  }
  for (const s of schedules) {
    await audit({ req, action: 'schedule.create', entityType: 'schedule', entityId: s.id, newData: { ...s, madeWithRoute: route.code } });
  }
  res.status(201).json({ data: route, schedules, returnRoute });
});

/**
 * Add schedules on a saved route: the same form and rules as "Also create schedules" on New route. All the times
 * are saved together (all or none). Trips are then made on Schedules & trips (Create trips), as for a new route.
 */
router.post('/:id/schedules', ...admin, validate({ params: idParam, body: routeSchedulesSchema }), async (req, res) => {
  const b = req.valid.body;
  const { route, made } = await withTransaction(async (client) => {
    const r = await one(`SELECT id, code, is_active FROM routes WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!r) throw AppError.notFound('Route not found');
    if (!r.isActive) throw AppError.conflict('This route is not active. Tick Active on the route first.');
    return { route: r, made: await insertSchedules(client, r.id, b) };
  });
  for (const s of made) {
    await audit({ req, action: 'schedule.create', entityType: 'schedule', entityId: s.id, newData: { ...s, addedToRoute: route.code } });
  }
  res.status(201).json({ data: made });
});

router.patch(
  '/:id',
  ...admin,
  validate({
    params: idParam,
    body: z
      .object({ name: text(3, 150), distanceKm: z.number().positive().max(5000), isActive: z.boolean() })
      .partial()
      .strict(),
  }),
  async (req, res) => {
    const { setSql, values } = buildUpdate(
      req.valid.body,
      { name: 'name', distanceKm: 'distance_km', isActive: 'is_active' },
      2,
    );
    const r = await one(`UPDATE routes SET ${setSql} WHERE id = $1 RETURNING id`, [req.valid.params.id, ...values]);
    if (!r) throw AppError.notFound('Route not found');
    res.json({ data: await getRouteWithStops(r.id) });
  },
);

/**
 * Delete a route nothing uses yet: no trips, schedules, promo codes or report settings. Its own stops and fares go
 * with it (the admin is told how many first). Otherwise: untick Active.
 */
router.delete('/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  const { id } = req.valid.params;
  await withTransaction(async (client) => {
    const r = await one(`SELECT * FROM routes WHERE id = $1 FOR UPDATE`, [id], client);
    if (!r) throw AppError.notFound('Route not found');
    const rules = { what: `Route ${r.code}`, instead: 'Untick "Active" in Edit to stop using it instead.' };
    await assertUnused(client, 'routes', id, { ...rules, skip: ['route_stops', 'fares'] });
    const { rows: stops } = await query(`SELECT * FROM route_stops WHERE route_id = $1 ORDER BY stop_order FOR UPDATE`, [id], client);
    for (const s of stops) await assertUnused(client, 'route_stops', s.id, { ...rules, skip: ['fares'] });
    const { rows: fares } = await query(`SELECT * FROM fares WHERE route_id = $1 ORDER BY id`, [id], client);
    await client.query(`DELETE FROM routes WHERE id = $1`, [id]); // its stops and fares go with it
    await audit({ req, client, action: 'route.delete', entityType: 'route', entityId: id, oldData: { ...r, stops, fares } });
  });
  res.status(204).end();
});

/**
 * Adds and removes stops on a route WITHOUT recreating the ones it keeps, so every booking, fare, voucher, cargo
 * list and load slip that points at a kept stop stays valid (this works after tickets are sold). Allowed when:
 *  - the first stop stays the same (a new start would move every trip's departure: that is a new route);
 *  - the stops it keeps stay in the same order (a sold Lahore -> Sargodha ticket must not run backwards);
 *  - a removed stop was never used (no bookings, vouchers, parcels...; its own fares go with it);
 *  - the last stop changes only while no bus of the route is on the road (it would end somewhere it is not going).
 * New stops can go anywhere after the first. Returns null when the change is not of this kind (the caller decides).
 */
async function mergeStops(client, { id, old, stops, deleteFares, confirmStopsChange }) {
  const newIdx = new Map(stops.map((s, i) => [s.terminalId, i]));
  const kept = old.filter((o) => newIdx.has(o.terminalId));
  const removed = old.filter((o) => !newIdx.has(o.terminalId));
  const added = stops.filter((s) => !old.some((o) => o.terminalId === s.terminalId));
  const sameStart = stops[0].terminalId === old[0].terminalId;
  const keptInOrder = kept.every((o, k) => k === 0 || newIdx.get(o.terminalId) > newIdx.get(kept[k - 1].terminalId));
  if (!sameStart || !keptInOrder || !kept.length) return null;

  const names = async (ids) => (ids.length
    ? (await query(`SELECT t.id, c.name AS city FROM terminals t JOIN cities c ON c.id = t.city_id WHERE t.id = ANY ($1::int[])`, [ids], client)).rows
    : []);
  const cityOf = new Map([...(await names([...added.map((s) => s.terminalId), ...removed.map((o) => o.terminalId)]))].map((t) => [t.id, t.city]));
  const list = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');

  // A new last stop while a bus of this route is on the road: it would suddenly end somewhere it is not going.
  if (stops[stops.length - 1].terminalId !== old[old.length - 1].terminalId) {
    const { rows: onRoad } = await query(
      `SELECT b.registration_no FROM trips t JOIN buses b ON b.id = t.bus_id WHERE t.route_id = $1 AND t.status = 'departed' ORDER BY t.departure_at`,
      [id],
      client,
    );
    if (onRoad.length) {
      throw new AppError(
        409,
        `Bus ${list(onRoad.map((r) => r.registrationNo))} on this route ${onRoad.length === 1 ? 'is' : 'are'} on the road. Change the last stop after ${onRoad.length === 1 ? 'it arrives' : 'they arrive'} (stops in the middle can be added now).`,
        'BUS_ON_ROAD',
      );
    }
  }
  // A stop that has been used keeps its history: it cannot be removed (its own fares can).
  for (const o of removed) {
    await assertUnused(client, 'route_stops', o.id, {
      what: `The ${cityOf.get(o.terminalId)} stop`,
      instead: 'Untick Boards and Drops on it instead: it then stays on the route but nothing is sold there.',
      skip: ['fares'],
    });
  }
  const removedIds = removed.map((o) => o.id);
  const faresGone = removedIds.length
    ? (await one(`SELECT count(*)::int AS n FROM fares WHERE from_stop_id = ANY ($1::int[]) OR to_stop_id = ANY ($1::int[])`, [removedIds], client)).n
    : 0;
  if (faresGone && !deleteFares) {
    throw new AppError(
      409,
      `Removing ${list(removed.map((o) => cityOf.get(o.terminalId)))} deletes ${faresGone} fare${faresGone === 1 ? '' : 's'} to and from ${removed.length === 1 ? 'it' : 'them'}. The route's other fares stay.`,
      'FARES_WOULD_BE_DELETED',
      { fares: faresGone },
    );
  }
  // Booked tickets stay as they are; the admin is told first, with what changes for those buses.
  const retimed = kept.some((o) => {
    const s = stops[newIdx.get(o.terminalId)];
    return o.minutesFromOrigin !== s.minutesFromOrigin || o.stayMinutes !== s.stayMinutes;
  });
  const booked = (await one(
    `SELECT count(*)::int AS n FROM bookings b JOIN trips t ON t.id = b.trip_id
     WHERE t.route_id = $1 AND t.status IN ('scheduled', 'delayed', 'boarding') AND b.status IN ('pending', 'confirmed')`,
    [id],
    client,
  )).n;
  if (booked && !confirmStopsChange) {
    const what = [
      added.length ? `also stop at ${list(added.map((s) => cityOf.get(s.terminalId)))}` : '',
      removed.length ? `no longer stop at ${list(removed.map((o) => cityOf.get(o.terminalId)))}` : '',
    ].filter(Boolean).join(' and ');
    throw new AppError(
      409,
      `${booked} booking${booked === 1 ? '' : 's'} on this route's coming trips keep${booked === 1 ? 's' : ''} ${booked === 1 ? 'its' : 'their'} ticket${booked === 1 ? '' : 's'}. Buses on this route will ${what}.${retimed ? ' Booked tickets show the new times: tell those passengers if a time moves earlier.' : ''}`,
      'STOPS_CHANGE_BOOKED',
      { bookings: booked },
    );
  }

  // Apply: removed stops (and their fares) go; kept stops are renumbered and updated in place; new stops are added.
  if (removedIds.length) {
    await client.query(`DELETE FROM fares WHERE from_stop_id = ANY ($1::int[]) OR to_stop_id = ANY ($1::int[])`, [removedIds]);
    await client.query(`DELETE FROM route_stops WHERE id = ANY ($1::int[])`, [removedIds]);
  }
  // Stop numbers are unique per route: move the kept ones out of the way first.
  await client.query(`UPDATE route_stops SET stop_order = stop_order + 1000 WHERE route_id = $1`, [id]);
  for (const [i, s] of stops.entries()) {
    const k = kept.find((o) => o.terminalId === s.terminalId);
    if (k) {
      await client.query(
        `UPDATE route_stops SET stop_order = $2, minutes_from_origin = $3, stay_minutes = $4, km_from_origin = $5,
                is_boarding_point = $6, is_dropping_point = $7
         WHERE id = $1`,
        [k.id, i + 1, s.minutesFromOrigin, s.stayMinutes, s.kmFromOrigin, s.isBoardingPoint, s.isDroppingPoint],
      );
    } else {
      await client.query(
        `INSERT INTO route_stops (route_id, terminal_id, stop_order, minutes_from_origin, stay_minutes, km_from_origin,
                                  is_boarding_point, is_dropping_point)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, s.terminalId, i + 1, s.minutesFromOrigin, s.stayMinutes, s.kmFromOrigin, s.isBoardingPoint, s.isDroppingPoint],
      );
    }
  }
  const duration = stops[stops.length - 1].minutesFromOrigin;
  await client.query(
    `UPDATE routes SET destination_terminal_id = $2, est_duration_minutes = $3 WHERE id = $1`,
    [id, stops[stops.length - 1].terminalId, duration],
  );
  // Trips not yet gone arrive at the new time (used when checking a bus is free).
  const moved = await query(
    `UPDATE trips SET arrival_at = departure_at + make_interval(mins => $2)
     WHERE route_id = $1 AND status IN ('scheduled', 'delayed', 'boarding')
       AND arrival_at IS DISTINCT FROM departure_at + make_interval(mins => $2)`,
    [id, duration],
    client,
  );
  return {
    added: added.map((s) => cityOf.get(s.terminalId)),
    removed: removed.map((o) => cityOf.get(o.terminalId)),
    faresDeleted: faresGone,
    bookingsOnRoute: booked,
    tripsRetimed: moved.rowCount ?? 0,
  };
}

/**
 * Save the route's stop list.
 *  - Same stops, new times / stays / km / Boards-Drops: updated in place (after bookings too; asked first when booked
 *    tickets would show new times).
 *  - Stops added (anywhere after the first) or unused stops removed: mergeStops above (after bookings too).
 *  - Anything else (a new first stop, stops reordered): the whole list is replaced, only while no bookings use the
 *    route. The route's fares belong to its old stops and are deleted with them: the request must say so (deleteFares).
 */
router.put(
  '/:id/stops',
  ...admin,
  validate({
    params: idParam,
    body: z
      .object({ stops: stopsArray, deleteFares: z.boolean().optional(), confirmTimesChange: z.boolean().optional(), confirmStopsChange: z.boolean().optional() })
      .strict(),
  }),
  async (req, res) => {
    const { id } = req.valid.params;
    const { stops, deleteFares, confirmTimesChange, confirmStopsChange } = req.valid.body;
    let faresDeleted = 0;
    let timesOnly = null; // set when only times, stays, km or Boards/Drops changed: the stops are updated in place
    let merged = null; // set when stops were added / removed in place (mergeStops)
    const route = await withTransaction(async (client) => {
      const exists = await one(`SELECT id FROM routes WHERE id = $1 FOR UPDATE`, [id], client);
      if (!exists) throw AppError.notFound('Route not found');
      await applyQasbaRules(client, stops);
      const { rows: old } = await query(
        `SELECT id, terminal_id, minutes_from_origin, stay_minutes, km_from_origin, is_boarding_point, is_dropping_point
         FROM route_stops WHERE route_id = $1 ORDER BY stop_order FOR UPDATE`,
        [id],
        client,
      );
      // Same terminals in the same order: update the stops in place. Their fares and bookings stay with them,
      // so this is allowed after bookings exist (booked tickets then show the new times).
      if (old.length === stops.length && old.every((o, i) => o.terminalId === stops[i].terminalId)) {
        const retimed = old.some((o, i) => o.minutesFromOrigin !== stops[i].minutesFromOrigin || o.stayMinutes !== stops[i].stayMinutes);
        const booked = retimed
          ? (await one(
              `SELECT count(*)::int AS n FROM bookings b JOIN trips t ON t.id = b.trip_id
               WHERE t.route_id = $1 AND t.status IN ('scheduled', 'delayed', 'boarding')
                 AND b.status IN ('pending', 'confirmed')`,
              [id],
              client,
            )).n
          : 0;
        if (booked && !confirmTimesChange) {
          throw new AppError(
            409,
            `${booked} booking${booked === 1 ? '' : 's'} on this route's coming trips will show the new times on their tickets. Tell those passengers if a time moves earlier.`,
            'TIMES_CHANGE_BOOKED',
            { bookings: booked },
          );
        }
        for (const [i, s] of stops.entries()) {
          await client.query(
            `UPDATE route_stops SET minutes_from_origin = $2, stay_minutes = $3, km_from_origin = $4,
                    is_boarding_point = $5, is_dropping_point = $6
             WHERE id = $1`,
            [old[i].id, s.minutesFromOrigin, s.stayMinutes, s.kmFromOrigin, s.isBoardingPoint, s.isDroppingPoint],
          );
        }
        const duration = stops[stops.length - 1].minutesFromOrigin;
        await client.query(`UPDATE routes SET est_duration_minutes = $2 WHERE id = $1`, [id, duration]);
        // Trips not yet gone arrive at the new time (used when checking a bus is free).
        const moved = await query(
          `UPDATE trips SET arrival_at = departure_at + make_interval(mins => $2)
           WHERE route_id = $1 AND status IN ('scheduled', 'delayed', 'boarding')
             AND arrival_at IS DISTINCT FROM departure_at + make_interval(mins => $2)`,
          [id, duration],
          client,
        );
        timesOnly = { old, bookingsShowingNewTimes: booked, tripsRetimed: moved.rowCount ?? 0 };
        return getRouteWithStops(id, client);
      }
      // Stops added (after the first) or unused ones removed: in place, keeping everything that uses the kept stops.
      merged = await mergeStops(client, { id, old, stops, deleteFares, confirmStopsChange });
      if (merged) {
        merged.old = old;
        return getRouteWithStops(id, client);
      }
      const used = await one(
        `SELECT EXISTS (SELECT 1 FROM bookings b JOIN route_stops rs ON rs.id = b.boarding_stop_id WHERE rs.route_id = $1) AS used`,
        [id],
        client,
      );
      if (used.used) {
        throw AppError.conflict(
          stops[0].terminalId !== old[0].terminalId
            ? 'The first stop (where the bus starts) cannot change once tickets are sold: every trip\'s departure would move. Create a new route instead.'
            : 'Stops that already have tickets keep their order. New stops can be added anywhere after the first stop; to change the order, create a new route.',
        );
      }
      faresDeleted = (await one(`SELECT count(*)::int AS n FROM fares WHERE route_id = $1`, [id], client)).n;
      if (faresDeleted && !deleteFares) {
        throw new AppError(
          409,
          `Saving these stops deletes this route's ${faresDeleted} fare${faresDeleted === 1 ? '' : 's'}: fares belong to the old stops. Set the fares again after saving.`,
          'FARES_WOULD_BE_DELETED',
          { fares: faresDeleted },
        );
      }
      await replaceStops(client, id, stops);
      await client.query(
        `UPDATE routes SET origin_terminal_id = $2, destination_terminal_id = $3, est_duration_minutes = $4 WHERE id = $1`,
        [id, stops[0].terminalId, stops[stops.length - 1].terminalId, stops[stops.length - 1].minutesFromOrigin],
      );
      return getRouteWithStops(id, client);
    });
    if (timesOnly) {
      const { old, ...counts } = timesOnly;
      await audit({ req, action: 'route.stops_update', entityType: 'route', entityId: id, oldData: { stops: old }, newData: { stops, ...counts } });
    } else if (merged) {
      const { old, ...change } = merged;
      await audit({ req, action: 'route.stops_update', entityType: 'route', entityId: id, oldData: { stops: old }, newData: { stops, ...change } });
    } else {
      await audit({ req, action: 'route.stops_replace', entityType: 'route', entityId: id, newData: { stops, faresDeleted } });
    }
    res.json({ data: route, inPlace: Boolean(timesOnly || merged), added: merged?.added ?? [], removed: merged?.removed ?? [] });
  },
);

export default router;
