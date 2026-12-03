import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Asks Vercel to rebuild the website (a Deploy Hook of the FRONTEND project), so its pre-rendered pages (what
 * Google and WhatsApp / Facebook previews read) show text just saved in the admin panel. The site itself already
 * shows the new text straight away. Off until DEPLOY_HOOK_URL is set. Never fails the save: a problem is logged.
 */
export async function rebuildWebsite(reason) {
  if (!env.DEPLOY_HOOK_URL) return false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(env.DEPLOY_HOOK_URL, { method: 'POST', signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    logger.info({ reason }, 'website rebuild requested');
    return true;
  } catch (err) {
    logger.warn({ reason, err: err.message }, 'website rebuild request failed');
    return false;
  }
}
