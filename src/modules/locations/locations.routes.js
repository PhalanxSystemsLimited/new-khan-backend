import { Router } from 'express';
import { z } from 'zod';
import { query, one, withTransaction } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth, requireRole, ADMIN_ROLES } from '../../middleware/auth.js';
import { AppError } from '../../utils/AppError.js';
import { buildUpdate } from '../../utils/sql.js';
import { audit } from '../../utils/audit.js';
import { assertUnused } from '../../utils/safeDelete.js';
import { idParam, intId, phone, text, longText } from '../../utils/schemas.js';

const router = Router();
const admin = [requireAuth, requireRole(...ADMIN_ROLES)];

// ---------------- Cities ----------------
router.get('/cities', async (_req, res) => {
  const { rows } = await query(
    `SELECT id, name, province, country FROM cities WHERE is_active ORDER BY name`,
  );
  res.json({ data: rows });
});

const citySchema = z
  .object({
    name: text(2, 80),
    province: text(2, 80).optional(),
    country: text(2, 80).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

router.post('/cities', ...admin, validate({ body: citySchema }), async (req, res) => {
  const b = req.valid.body;
  const city = await one(
    `INSERT INTO cities (name, province, country, is_active)
     VALUES ($1, $2, COALESCE($3, 'Pakistan'), COALESCE($4, TRUE)) RETURNING *`,
    [b.name, b.province ?? null, b.country ?? null, b.isActive ?? null],
  );
  res.status(201).json({ data: city });
});

router.patch('/cities/:id', ...admin, validate({ params: idParam, body: citySchema.partial() }), async (req, res) => {
  const { setSql, values } = buildUpdate(
    req.valid.body,
    { name: 'name', province: 'province', country: 'country', isActive: 'is_active' },
    2,
  );
  const city = await one(`UPDATE cities SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]);
  if (!city) throw AppError.notFound('City not found');
  res.json({ data: city });
});

/** Only a city with no terminals and no cargo rates (one added by mistake). Otherwise: untick Active. */
router.delete('/cities/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  await withTransaction(async (client) => {
    const city = await one(`SELECT * FROM cities WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!city) throw AppError.notFound('City not found');
    await assertUnused(client, 'cities', city.id, { what: `City ${city.name}`, instead: 'Untick "Active" in Edit to hide it from the booking search instead.' });
    await client.query(`DELETE FROM cities WHERE id = $1`, [city.id]);
    await audit({ req, client, action: 'city.delete', entityType: 'city', entityId: city.id, oldData: city });
  });
  res.status(204).end();
});

// ---------------- Terminals ----------------
router.get(
  '/terminals',
  validate({ query: z.object({ cityId: intId.optional() }).strict() }),
  async (req, res) => {
    const { cityId } = req.valid.query;
    const { rows } = await query(
      `SELECT t.id, t.city_id, c.name AS city_name, t.name, t.code, t.address, t.phone, t.latitude, t.longitude
       FROM terminals t JOIN cities c ON c.id = t.city_id
       WHERE t.is_active AND ($1::int IS NULL OR t.city_id = $1)
       ORDER BY c.name, t.name`,
      [cityId ?? null],
    );
    res.json({ data: rows });
  },
);

const terminalSchema = z
  .object({
    cityId: intId,
    name: text(2, 120),
    // Optional: the admin form no longer asks for it (the New Khan team does not use terminal codes); the system
    // makes one from the city when it is left out (autoTerminalCode).
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{2,10}$/, 'Code: 2-10 letters, digits or hyphens').optional(),
    address: longText(500).optional(),
    phone: phone.nullable().optional(), // a Pakistani mobile, as for bookings; null on Edit removes it
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    isActive: z.boolean().optional(),
    isOrigin: z.boolean().optional(), // Lahore, Multan: where a bus's round trip starts and ends
  })
  .strict();

const TERMINAL_COLS = {
  cityId: 'city_id',
  name: 'name',
  code: 'code',
  address: 'address',
  phone: 'phone',
  latitude: 'latitude',
  longitude: 'longitude',
  isActive: 'is_active',
  isOrigin: 'is_origin',
};

/**
 * A terminal's code when none is given: NK- and the city's first three letters (Multan -> NK-MUL), then -2, -3 ...
 * when taken (a second terminal in the city, or two towns starting alike). Internal only: tickets, vouchers and
 * reports show the terminal's name and city. Existing terminals keep their codes.
 */
async function autoTerminalCode(cityId) {
  const city = await one(`SELECT name FROM cities WHERE id = $1`, [cityId]);
  if (!city) throw AppError.badRequest('Choose a city.', [{ field: 'cityId', message: 'Choose a city.' }]);
  const letters = String(city.name).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3).padEnd(3, 'X');
  const base = `NK-${letters}`;
  const { rows } = await query(`SELECT code FROM terminals WHERE code = $1 OR code LIKE $2`, [base, `${base}-%`]);
  const taken = new Set(rows.map((r) => r.code));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  throw AppError.conflict('Too many terminals for this town.');
}

router.post('/terminals', ...admin, validate({ body: terminalSchema }), async (req, res) => {
  const b = req.valid.body;
  // Two terminals saved at the same moment could pick the same free code: the database refuses the second, which
  // then takes the next one.
  let t = null;
  for (let attempt = 0; !t; attempt++) {
    const code = b.code ?? (await autoTerminalCode(b.cityId));
    try {
      t = await one(
        `INSERT INTO terminals (city_id, name, code, address, phone, latitude, longitude, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, TRUE)) RETURNING *`,
        [b.cityId, b.name, code, b.address ?? null, b.phone ?? null, b.latitude ?? null, b.longitude ?? null, b.isActive ?? null],
      );
    } catch (err) {
      if (err.code !== '23505' || b.code || attempt >= 4) throw err;
    }
  }
  if (b.isOrigin !== undefined) Object.assign(t, await one(`UPDATE terminals SET is_origin = $2 WHERE id = $1 RETURNING is_origin`, [t.id, b.isOrigin]));
  res.status(201).json({ data: t });
});

router.patch(
  '/terminals/:id',
  ...admin,
  validate({ params: idParam, body: terminalSchema.partial() }),
  async (req, res) => {
    const { setSql, values } = buildUpdate(req.valid.body, TERMINAL_COLS, 2);
    const t = await one(`UPDATE terminals SET ${setSql} WHERE id = $1 RETURNING *`, [req.valid.params.id, ...values]);
    if (!t) throw AppError.notFound('Terminal not found');
    res.json({ data: t });
  },
);

/** Only a terminal on no route, parcel, voucher or staff account (one added by mistake). Otherwise: untick Active. */
router.delete('/terminals/:id', ...admin, validate({ params: idParam }), async (req, res) => {
  await withTransaction(async (client) => {
    const t = await one(`SELECT * FROM terminals WHERE id = $1 FOR UPDATE`, [req.valid.params.id], client);
    if (!t) throw AppError.notFound('Terminal not found');
    await assertUnused(client, 'terminals', t.id, { what: `Terminal ${t.name}`, instead: 'Untick "Active" in Edit to stop using it instead.' });
    await client.query(`DELETE FROM terminals WHERE id = $1`, [t.id]);
    await audit({ req, client, action: 'terminal.delete', entityType: 'terminal', entityId: t.id, oldData: t });
  });
  res.status(204).end();
});

export default router;
