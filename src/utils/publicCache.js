/**
 * For public data that is the same for every visitor and rarely changes (site content, the city list): Vercel's
 * CDN keeps the response for 60 seconds and, once older, serves it while fetching a fresh copy in the background
 * (up to 10 minutes). Browsers keep it for 60 seconds. Most visitors then get it from the CDN without waking the server or touching the database.
 * An admin change reaches visitors within about a minute.
 *
 * Vary: Origin keeps one copy per website address, because the CORS headers name the address that asked
 * (www and non-www, the vercel.app address...).
 *
 * Only for successful responses of public, non-personal data: never for seats, fares, bookings, payments or admin.
 */
export function publicCache(res) {
  res.set('Cache-Control', 'public, max-age=60'); // the browser
  res.set('Vercel-CDN-Cache-Control', 'max-age=60, stale-while-revalidate=600'); // Vercel's CDN only
  res.vary('Origin');
}
