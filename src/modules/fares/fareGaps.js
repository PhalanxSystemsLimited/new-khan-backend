import { query } from '../../config/db.js';

/**
 * Missing fares: the stop pairs a bus of a class cannot be sold on. A pair is a boarding stop and a later drop-off
 * stop of the route (the same pairs the Fares page lists); it is missing when no fare of that class is valid on the
 * date, which is the same lookup booking and the counter use (fares.service.js, home.routes.js).
 * Read-only: these only feed warnings, nothing here changes what can be sold.
 */

const TZ = 'Asia/Karachi';

/** SQL: the route's stop pairs, `bs` (boarding stop) and `ds` (a later drop-off stop). */
const PAIRS = `route_stops bs
  JOIN route_stops ds ON ds.route_id = bs.route_id AND ds.is_dropping_point AND ds.stop_order > bs.stop_order`;

/** SQL condition: pair bs → ds has no fare of the class valid on the date (both SQL expressions). */
function noFare(classExpr, dateExpr) {
  return `NOT EXISTS (
    SELECT 1 FROM fares f
    WHERE f.route_id = bs.route_id AND f.from_stop_id = bs.id AND f.to_stop_id = ds.id AND f.bus_class = ${classExpr}
      AND f.valid_from <= ${dateExpr} AND (f.valid_to IS NULL OR f.valid_to >= ${dateExpr}))`;
}

function missingPairsFrom(routeExpr, classExpr, dateExpr) {
  return `FROM ${PAIRS} WHERE bs.route_id = ${routeExpr} AND bs.is_boarding_point AND ${noFare(classExpr, dateExpr)}`;
}

/** A subquery: how many pairs have no fare (0 = all set). */
export function missingCountSql(routeExpr, classExpr, dateExpr) {
  return `(SELECT count(*)::int ${missingPairsFrom(routeExpr, classExpr, dateExpr)})`;
}

/** A subquery: how many pairs the route has in all (boarding stop → later drop-off stop). */
export function pairCountSql(routeExpr) {
  return `(SELECT count(*)::int FROM ${PAIRS} WHERE bs.route_id = ${routeExpr} AND bs.is_boarding_point)`;
}

/** Today in Pakistan, as SQL. */
export const TODAY_SQL = `(now() AT TIME ZONE '${TZ}')::date`;

/**
 * For one route on a date: the number of pairs, and the missing pairs of every class.
 * → { pairs, missing: { executive: [{ fromStopId, fromTerminal, toStopId, toTerminal }], ... } } (only classes with gaps)
 */
export async function routeCoverage(routeId, date) {
  const dateSql = date ? '$2::date' : TODAY_SQL;
  const params = date ? [routeId, date] : [routeId];
  const [{ rows: [{ pairs }] }, { rows }] = await Promise.all([
    query(`SELECT ${pairCountSql('$1::int')} AS pairs`, params.slice(0, 1)),
    query(
      `SELECT k.cls::text AS bus_class, bs.id AS from_stop_id, ft.name AS from_terminal, ds.id AS to_stop_id, tt.name AS to_terminal
       FROM unnest(enum_range(NULL::bus_class)) AS k(cls)
       CROSS JOIN ${PAIRS}
       JOIN terminals ft ON ft.id = bs.terminal_id JOIN terminals tt ON tt.id = ds.terminal_id
       WHERE bs.route_id = $1::int AND bs.is_boarding_point AND ${noFare('k.cls', dateSql)}
       ORDER BY k.cls, bs.stop_order, ds.stop_order`,
      params,
    ),
  ]);
  const missing = {};
  for (const r of rows) {
    (missing[r.busClass] ??= []).push({ fromStopId: r.fromStopId, fromTerminal: r.fromTerminal, toStopId: r.toStopId, toTerminal: r.toTerminal });
  }
  return { pairs, missing };
}

/**
 * Every active route, today: its number of stop pairs and how many have no fare of each class (schedule forms warn
 * with it while a route and class are chosen). → [{ routeId, pairs, missing: { economy: 4, executive: 0, ... } }]
 */
export async function allCoverage() {
  const { rows } = await query(
    `SELECT r.id AS route_id, k.cls::text AS bus_class, ${pairCountSql('r.id')} AS pairs,
            ${missingCountSql('r.id', 'k.cls', TODAY_SQL)} AS missing
     FROM routes r CROSS JOIN unnest(enum_range(NULL::bus_class)) AS k(cls)
     WHERE r.is_active ORDER BY r.id`,
  );
  const out = new Map();
  for (const r of rows) {
    const x = out.get(r.routeId) ?? { routeId: r.routeId, pairs: r.pairs, missing: {} };
    x.missing[r.busClass] = r.missing;
    out.set(r.routeId, x);
  }
  return [...out.values()];
}

/**
 * Every active route and class IN USE that has missing fares. A class is in use on a route when an active schedule
 * runs it (the schedule's class, or its default bus's class) or an upcoming trip's bus is of it. Each schedule is
 * checked on today (or its start date), each trip on its own day.
 * → [{ routeId, routeName, busClass, pairs, missing: [pair...], trips, firstTrip: { id, departureAt, busNo }, schedules }]
 */
export async function fareGaps() {
  const { rows } = await query(
    `WITH uses AS (
       SELECT t.route_id, b.bus_class, (t.departure_at AT TIME ZONE '${TZ}')::date AS on_date,
              t.id AS trip_id, NULL::int AS schedule_id, t.departure_at, b.registration_no AS bus_no
       FROM trips t JOIN buses b ON b.id = t.bus_id
       WHERE t.status IN ('scheduled', 'delayed', 'boarding') AND t.departure_at > now() - interval '12 hours'
       UNION ALL
       SELECT s.route_id, s.bus_class, GREATEST(${TODAY_SQL}, s.effective_from), NULL, s.id, NULL, NULL
       FROM schedules s WHERE s.is_active AND (s.effective_to IS NULL OR s.effective_to >= ${TODAY_SQL})
       UNION ALL
       SELECT s.route_id, b.bus_class, GREATEST(${TODAY_SQL}, s.effective_from), NULL, s.id, NULL, NULL
       FROM schedules s JOIN buses b ON b.id = s.default_bus_id
       WHERE s.is_active AND (s.effective_to IS NULL OR s.effective_to >= ${TODAY_SQL}) AND b.bus_class <> s.bus_class
     )
     SELECT u.route_id, r.name AS route_name, u.bus_class::text AS bus_class,
            bs.id AS from_stop_id, ft.name AS from_terminal, ds.id AS to_stop_id, tt.name AS to_terminal,
            bs.stop_order AS from_order, ds.stop_order AS to_order,
            array_remove(array_agg(DISTINCT u.trip_id), NULL) AS trip_ids,
            array_remove(array_agg(DISTINCT u.schedule_id), NULL) AS schedule_ids,
            (array_agg(u.trip_id ORDER BY u.departure_at) FILTER (WHERE u.trip_id IS NOT NULL))[1] AS first_trip_id,
            min(u.departure_at) AS first_at,
            (array_agg(u.bus_no ORDER BY u.departure_at) FILTER (WHERE u.trip_id IS NOT NULL))[1] AS first_bus
     FROM uses u
     JOIN routes r ON r.id = u.route_id AND r.is_active
     JOIN ${PAIRS.replace('route_stops bs', 'route_stops bs ON bs.route_id = u.route_id AND bs.is_boarding_point')}
     JOIN terminals ft ON ft.id = bs.terminal_id JOIN terminals tt ON tt.id = ds.terminal_id
     WHERE ${noFare('u.bus_class', 'u.on_date')}
     GROUP BY u.route_id, r.name, u.bus_class, bs.id, ft.name, ds.id, tt.name, bs.stop_order, ds.stop_order
     ORDER BY r.name, u.bus_class, bs.stop_order, ds.stop_order`,
  );
  const routeIds = [...new Set(rows.map((r) => r.routeId))];
  const pairCounts = routeIds.length
    ? (await query(`SELECT r.id, ${pairCountSql('r.id')} AS pairs FROM routes r WHERE r.id = ANY ($1::int[])`, [routeIds])).rows
    : [];

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.routeId}|${r.busClass}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        routeId: r.routeId, routeName: r.routeName, busClass: r.busClass,
        pairs: pairCounts.find((p) => p.id === r.routeId)?.pairs ?? 0,
        missing: [], tripIds: new Set(), scheduleIds: new Set(), firstTrip: null,
      };
      groups.set(key, g);
    }
    g.missing.push({ fromStopId: r.fromStopId, fromTerminal: r.fromTerminal, toStopId: r.toStopId, toTerminal: r.toTerminal });
    for (const id of r.tripIds) g.tripIds.add(String(id));
    for (const id of r.scheduleIds) g.scheduleIds.add(id);
    if (r.firstTripId && (!g.firstTrip || new Date(r.firstAt) < new Date(g.firstTrip.departureAt))) {
      g.firstTrip = { id: String(r.firstTripId), departureAt: r.firstAt, busNo: r.firstBus };
    }
  }
  return [...groups.values()].map(({ tripIds, scheduleIds, ...g }) => ({ ...g, trips: tripIds.size, schedules: scheduleIds.size }));
}
