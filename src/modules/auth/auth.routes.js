import { Router } from 'express';
import { z } from 'zod';
import { supabaseAdmin, supabasePublic } from '../../config/supabase.js';
import { env } from '../../config/env.js';
import { one } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { forgetUserTokens, requireAuth } from '../../middleware/auth.js';
import { accountEmailLimiter, authLimiter, otpLimiter } from '../../middleware/rateLimit.js';
import { AppError } from '../../utils/AppError.js';
import { authBusy, authServiceBusy } from '../../utils/authService.js';
import { cnic, email, password, personName, phone } from '../../utils/schemas.js';
import { cnicDisplay } from '../../utils/cnic.js';

const router = Router();

const sessionPayload = (session, user) => ({
  accessToken: session?.access_token,
  refreshToken: session?.refresh_token,
  expiresAt: session?.expires_at,
  tokenType: 'bearer',
  user: user ? { id: user.id, email: user.email, phone: user.phone } : undefined,
});

const INVALID_LOGIN = 'Invalid email or password';

/**
 * Sign in, Verify now and Forgot password say plainly when an email has no account (Create account already says
 * when one exists, so hiding it here only confused customers). All three stay rate-limited.
 */
const noAccount = (lead) => new AppError(404, `${lead}there's no account with this email. Create an account first.`, 'NO_ACCOUNT');

/** The Supabase account for an email (any capitals): { id, confirmed } or null. Read-only. */
const accountByEmail = (mail) =>
  one(
    `SELECT id, email_confirmed_at IS NOT NULL AS confirmed FROM auth.users
     WHERE lower(email) = lower($1) AND deleted_at IS NULL AND NOT COALESCE(is_anonymous, FALSE)
     ORDER BY created_at LIMIT 1`,
    [mail],
  );

/** Supabase's own email limit (per hour), said plainly. */
const tooManyEmails = () =>
  new AppError(429, 'Too many emails were sent in a short time. Please wait a few minutes and try again.', 'TOO_MANY_EMAILS');

const accountExists = () =>
  new AppError(
    409,
    'An account with this email already exists. Sign in, or if you have not verified your email yet, press "Verify now" to get a new link.',
    'ACCOUNT_EXISTS',
  );

const signupSchema = z
  .object({
    fullName: personName,
    email,
    password,
    phone, // required
    // Optional. When given, every booking made with this account carries it (checked for counter refunds).
    cnic: cnic.optional(),
  })
  .strict();

router.post('/signup', authLimiter, validate({ body: signupSchema }), async (req, res) => {
  const { fullName, email: mail, password: pwd, phone: tel, cnic: id } = req.valid.body;
  const { data, error } = await supabasePublic().auth.signUp({
    email: mail,
    password: pwd,
    options: {
      data: { full_name: fullName },
      emailRedirectTo: env.AUTH_REDIRECT_URL,
    },
  });
  if (error) {
    req.log.info({ code: error.code, status: error.status }, 'signup failed');
    if (authServiceBusy(error)) throw authBusy();
    // Say why, where it is safe to: Supabase's email limit and weak passwords are not secrets.
    if (error.code === 'over_email_send_rate_limit' || error.status === 429) {
      throw new AppError(429, 'Too many accounts were created in the last hour. Please try again later, or sign in with a phone code.', 'TOO_MANY_SIGNUPS');
    }
    if (error.code === 'weak_password') {
      throw AppError.badRequest('That password is too weak. Use at least 8 characters with an upper-case letter, a lower-case letter, a number and a special character.');
    }
    if (error.code === 'email_address_invalid') throw AppError.badRequest('That email address cannot be used. Please check it.');
    if (error.code === 'user_already_exists' || error.code === 'email_exists') throw accountExists();
    throw AppError.badRequest('Unable to create account. The email may already be registered or the password is too weak.');
  }

  // Email already registered and confirmed: Supabase answers with a placeholder user that has no identities.
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) throw accountExists();

  if (data.user) {
    // The profile row is created by the auth trigger. Phone is stored unverified, for booking contact purposes.
    await one(`UPDATE users SET phone = $2 WHERE id = $1 AND phone IS NULL`, [data.user.id, tel]).catch(() => {});
    if (id) await one(`UPDATE users SET cnic = $2 WHERE id = $1 AND cnic IS NULL`, [data.user.id, cnicDisplay(id)]).catch(() => {});
  }

  res.status(201).json({
    message: data.session
      ? 'Account created.'
      : 'Account created. Please check your email to confirm your address.',
    ...(data.session ? sessionPayload(data.session, data.user) : {}),
  });
});

router.post(
  '/login',
  authLimiter,
  validate({ body: z.object({ email, password: z.string().min(1).max(72) }).strict() }),
  async (req, res) => {
    if (!(await accountByEmail(req.valid.body.email))) throw noAccount('Sign-in failed: ');
    const { data, error } = await supabasePublic().auth.signInWithPassword(req.valid.body);
    // Supabase's own limit or an outage: never "wrong password" for a right one.
    if (authServiceBusy(error)) {
      req.log.warn({ code: error.code, status: error.status }, 'sign-in service busy');
      throw authBusy();
    }
    // Supabase only says "not confirmed" once the password is right.
    if (error?.code === 'email_not_confirmed') {
      throw new AppError(403, 'Your email is not verified yet. Press "Verify now" to get a new verification link.', 'EMAIL_NOT_CONFIRMED');
    }
    if (error?.code === 'invalid_credentials') {
      throw new AppError(401, 'The password is wrong. Try again, or use "Forgot password?".', 'WRONG_PASSWORD');
    }
    if (error || !data.session) throw AppError.unauthorized(INVALID_LOGIN);
    res.json(sessionPayload(data.session, data.user));
  },
);

// ---- Phone OTP login (requires an SMS provider configured in Supabase Auth) ----
router.post(
  '/otp/send',
  otpLimiter,
  validate({ body: z.object({ phone }).strict() }),
  async (req, res) => {
    const { error } = await supabasePublic().auth.signInWithOtp({ phone: req.valid.body.phone });
    if (error) req.log.warn({ code: error.code }, 'OTP send failed');
    // Same response either way to avoid leaking information.
    res.json({ message: 'If the number is valid, a verification code has been sent.' });
  },
);

router.post(
  '/otp/verify',
  authLimiter,
  validate({ body: z.object({ phone, token: z.string().regex(/^\d{6}$/, 'Code must be 6 digits') }).strict() }),
  async (req, res) => {
    const { data, error } = await supabasePublic().auth.verifyOtp({
      phone: req.valid.body.phone,
      token: req.valid.body.token,
      type: 'sms',
    });
    if (authServiceBusy(error)) throw authBusy();
    if (error || !data.session) throw AppError.unauthorized('Invalid or expired code');
    res.json(sessionPayload(data.session, data.user));
  },
);

router.post(
  '/refresh',
  authLimiter,
  validate({ body: z.object({ refreshToken: z.string().min(10).max(512) }).strict() }),
  async (req, res) => {
    const { data, error } = await supabasePublic().auth.refreshSession({
      refresh_token: req.valid.body.refreshToken,
    });
    // Busy is not "expired": a 401 here signs the person out, a 503 keeps them signed in to try again.
    if (authServiceBusy(error)) {
      req.log.warn({ code: error.code, status: error.status }, 'session refresh: sign-in service busy');
      throw new AppError(503, 'The system is busy, please try again in a moment.', 'RETRY');
    }
    if (error || !data.session) throw AppError.unauthorized('Session expired, please log in again');
    res.json(sessionPayload(data.session, data.user));
  },
);

router.post('/logout', requireAuth, async (req, res) => {
  // Revokes all refresh tokens for this session.
  const { error } = await supabaseAdmin.auth.admin.signOut(req.accessToken, 'global');
  if (error) req.log.warn({ code: error.code }, 'logout failed');
  forgetUserTokens(req.user.id);
  res.json({ message: 'Logged out' });
});

/** Send the account-confirmation email again (the first one was lost, expired, or never opened). */
router.post(
  '/resend-confirmation',
  accountEmailLimiter,
  validate({ body: z.object({ email }).strict() }),
  async (req, res) => {
    const account = await accountByEmail(req.valid.body.email);
    if (!account) throw noAccount("The verification email can't be sent: ");
    if (account.confirmed) throw new AppError(409, 'This email is already verified. Just sign in.', 'ALREADY_VERIFIED');
    const { error } = await supabasePublic().auth.resend({
      type: 'signup',
      email: req.valid.body.email,
      options: { emailRedirectTo: env.AUTH_REDIRECT_URL },
    });
    if (error) {
      req.log.warn({ code: error.code, status: error.status }, 'resend confirmation failed');
      if (authServiceBusy(error)) throw authBusy();
      if (error.code === 'over_email_send_rate_limit' || error.status === 429) throw tooManyEmails();
      throw new AppError(502, 'The verification email could not be sent right now. Please try again in a few minutes.', 'EMAIL_NOT_SENT');
    }
    res.json({ message: 'A new verification link has been sent. Open it from your inbox (check spam too), then sign in.' });
  },
);

router.post(
  '/password/forgot',
  accountEmailLimiter,
  validate({ body: z.object({ email }).strict() }),
  async (req, res) => {
    if (!(await accountByEmail(req.valid.body.email))) throw noAccount("The reset link can't be sent: ");
    const { error } = await supabasePublic().auth.resetPasswordForEmail(req.valid.body.email, {
      redirectTo: env.AUTH_REDIRECT_URL,
    });
    if (error) {
      req.log.warn({ code: error.code, status: error.status }, 'password reset email failed');
      if (authServiceBusy(error)) throw authBusy();
      if (error.code === 'over_email_send_rate_limit' || error.status === 429) throw tooManyEmails();
      throw new AppError(502, 'The reset link could not be sent right now. Please try again in a few minutes.', 'EMAIL_NOT_SENT');
    }
    res.json({ message: 'A reset link has been sent to this email. Check your inbox and spam folder.' });
  },
);

/** Set a new password. Works for a logged-in user or the recovery session from the reset email. */
router.post(
  '/password/reset',
  authLimiter,
  requireAuth,
  validate({ body: z.object({ password }).strict() }),
  async (req, res) => {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, {
      password: req.valid.body.password,
    });
    if (error) throw AppError.badRequest('Unable to update password');
    // Invalidate other sessions after a password change.
    await supabaseAdmin.auth.admin.signOut(req.accessToken, 'others').catch(() => {});
    forgetUserTokens(req.user.id);
    res.json({ message: 'Password updated' });
  },
);

export default router;
