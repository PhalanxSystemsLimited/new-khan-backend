import { AppError } from './AppError.js';

/**
 * Supabase Auth could not give a proper answer: its own request limit per internet address (every sign-in passes
 * through this server, so Supabase sees the server's address, not the customer's), an outage, or the network.
 * Not the person's fault: they are told to wait a moment, never "wrong password" or "session expired".
 * Supabase's EMAIL limit is not included: that one has its own message ("too many emails").
 */
export function authServiceBusy(error) {
  if (!error) return false;
  if (error.code === 'over_email_send_rate_limit') return false;
  const status = Number(error.status) || 0; // 0 / missing: no answer at all (network, timeout)
  return error.code === 'over_request_rate_limit' || status === 429 || status === 0 || status >= 500;
}

/** Sign in, create account, phone code: too many people at once. */
export const authBusy = () =>
  new AppError(503, 'Too many people are signing in right now. Please wait a minute and try again.', 'AUTH_BUSY');

/** A signed-in request whose sign-in could not be checked just now: try again (the person stays signed in). */
export const authCheckBusy = () => new AppError(503, 'The system is busy, please try again in a moment.', 'RETRY');
