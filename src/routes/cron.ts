import { createHash, timingSafeEqual } from 'node:crypto';
import type { App } from '../app';
import { renewWatches } from '../cron/renewWatch';
import { ApiError } from '../http/envelope';
import type { Handler } from '../http/types';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time Bearer check; an unset CRON_SECRET rejects everything. */
export function verifyCronSecret(header: string | string[] | undefined, secret: string | undefined): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(\S+)$/i.exec(value) : null;
  if (!secret || !match) return false;
  return timingSafeEqual(digest(match[1]), digest(secret));
}

/**
 * GET /api/cron/renew-watch: invoked daily by Vercel Cron, which sends `Authorization: Bearer $CRON_SECRET`.
 * Renews the Gmail watch for accounts whose watch expires within 24 hours.
 */
export function renewWatchHandler(getApp: () => App): Handler {
  return async (req) => {
    const app = getApp();
    if (!verifyCronSecret(req.headers.authorization, app.config.cronSecret)) {
      throw new ApiError('UNAUTHENTICATED', 'A valid cron secret is required.');
    }
    const summary = await renewWatches({ users: app.users, openMailbox: (user) => app.openMailbox(user), now: app.now, log: app.log });
    return { status: 200, body: summary };
  };
}
