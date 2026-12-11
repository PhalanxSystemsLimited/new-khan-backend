import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
// Only read inside the limit functions (at request time), so the two modules importing each other is safe.
import { STAFF_ROLES } from './auth.js';

/*
 * In-memory rate limiting (fits a single Node process on Hostinger).
 * If you later run several instances, plug a shared store such as
 * rate-limit-redis into each limiter via the `store` option.
 *
 * IMPORTANT: app.set('trust proxy', N) must match your proxy setup so
 * req.ip is the real client IP and not the proxy's.
 */

const message = (msg) => ({
  error: { code: 'RATE_LIMITED', message: msg },
});

const base = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
};

/** Key by authenticated user when available, otherwise by IP. */
const userOrIp = (req) => (req.user ? `u:${req.user.id}` : `ip:${req.ip}`);

/** The request carries a sign-in token (checked later, in requireAuth / optionalAuth). */
const hasToken = (req) => typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');

/**
 * Applies to every request, per internet address. Visitors who are not signed in: 1,500 per 15 minutes (mobile
 * networks in Pakistan put many customers behind one address, so this is set for a crowd, not one person).
 * Requests with a sign-in token are counted separately and get a much higher ceiling, because the staff of a
 * terminal (counter PCs, cargo desk, manager) usually share one office connection. Each signed-in person is also
 * limited on their own (accountLimiter), and made-up tokens are stopped by badTokenLimiter.
 */
export const globalLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: (req) => (hasToken(req) ? 3000 : 1500),
  keyGenerator: (req) => `${hasToken(req) ? 'signed-in' : 'visitor'}:${req.ip}`,
  message: message('Too many requests, please try again later.'),
});

/**
 * Sign-in tokens that turn out to be invalid, per internet address: 30 per 15 minutes. Only refused tokens count
 * (answers other than 401 are not counted), so a token that expires now and then never gets near it.
 */
export const badTokenLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  skip: (req) => !hasToken(req),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401,
  message: message('Too many requests with an invalid sign-in. Sign in again, or wait 15 minutes.'),
});

/**
 * Each signed-in person: 900 requests per 15 minutes (about one a second), whatever connection they use. A busy
 * counter clerk uses a fraction of it; one account that runs wild is stopped without stopping their colleagues.
 * Used by requireAuth / optionalAuth once the person is known (countAccount below).
 */
const accountLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 900,
  keyGenerator: (req) => `u:${req.user.id}`,
  handler: (_req, res, _next, options) => res.status(options.statusCode).json(
    message('Too many requests from this account. Wait a minute, then try again.'),
  ),
});

/** Counts the request against its signed-in person once (a request can pass through requireAuth more than once). */
export function countAccount(req, res, next) {
  if (!req.user || req.accountCounted) return next();
  req.accountCounted = true;
  return accountLimiter(req, res, next);
}

/**
 * Which account a sign-in attempt is for: the email or phone typed in, or (refresh) a fingerprint of the refresh
 * token. Empty when the request names none (password reset: the account comes from the token checked after this).
 */
function authTarget(req) {
  const b = req.body ?? {};
  if (b.email || b.phone) return String(b.email || b.phone).trim().toLowerCase().slice(0, 64);
  if (b.refreshToken) return 'rt:' + crypto.createHash('sha256').update(String(b.refreshToken)).digest('hex').slice(0, 24);
  return '';
}

/**
 * Login / signup / code check / refresh / password reset: brute-force protection. Only failed attempts count.
 * Two counts: 10 failures per account on one internet address (one person mistyping their password stops only
 * themselves, not the whole terminal office or everyone on the same mobile network), and 100 failures per address
 * across all accounts (one address cannot try a few guesses on thousands of accounts). Supabase's own sign-in
 * service keeps limits of its own as well.
 */
/**
 * Only refusals count as failed attempts (wrong password, no account, bad code). Not a "busy, try again" (5xx):
 * when Supabase's sign-in service was busy, real customers pressing Sign in again must not lock themselves out.
 */
const notAFailedAttempt = (_req, res) => res.statusCode < 400 || res.statusCode >= 500;
const authAccountLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  requestWasSuccessful: notAFailedAttempt,
  keyGenerator: (req) => `${req.ip}|${authTarget(req)}`,
  message: message('Too many sign-in attempts for this account, please try again in 15 minutes.'),
});
const authAddressLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 100,
  skipSuccessfulRequests: true,
  requestWasSuccessful: notAFailedAttempt,
  message: message('Too many authentication attempts, please try again in 15 minutes.'),
});
export const authLimiter = [authAddressLimiter, authAccountLimiter];

/** OTP / password-reset senders cost money (SMS) and can be abused for spam. */
const otpTargetLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => {
    const target = String(req.body?.phone || req.body?.email || '').toLowerCase().slice(0, 64);
    return `${req.ip}|${target}`;
  },
  message: message('Too many codes requested. Please wait before trying again.'),
});
/**
 * Across all emails from one internet address: Verify now and Forgot password say when an email has no
 * account, so one address cannot test a long list of emails (30 an hour is plenty for a busy counter office).
 */
const otpAddressLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: 30,
  message: message('Too many requests from this connection. Please wait an hour and try again.'),
});
export const otpLimiter = otpTargetLimiter;
/** Verify now and Forgot password (they say when an email has no account): both limits. Not counter refund codes. */
export const accountEmailLimiter = [otpAddressLimiter, otpTargetLimiter];

/**
 * Creating bookings, per signed-in person. Customers: 20 an hour (and at most 3 unpaid at once, checked in the
 * database). Counter staff sell all day, a ticket every few minutes at a rush: 600 an hour, which only stops a
 * runaway script.
 */
export const bookingLimiter = rateLimit({
  ...base,
  windowMs: 60 * 60 * 1000,
  limit: (req) => (STAFF_ROLES.includes(req.user?.role) ? 600 : 20),
  keyGenerator: userOrIp,
  message: message('Too many booking attempts. Please try again later.'),
});

/** "Apply promo code" on the website: a customer tries a few codes, nobody guesses thousands. */
export const promoLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 15,
  keyGenerator: userOrIp,
  message: message('Too many promo codes tried. Please wait a few minutes and try again.'),
});

/** Public PNR / phone lookup: stops enumeration of booking references. */
export const lookupLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 40,
  message: message('Too many lookups, please try again later.'),
});

/** Payment initiation. */
export const paymentLimiter = rateLimit({
  ...base,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: userOrIp,
  message: message('Too many payment attempts, please try again later.'),
});

/** Trip search and seat maps, per internet address (set for many customers behind one mobile address). */
export const searchLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: 300,
  message: message('Too many searches, please slow down.'),
});
