import type { App } from '../app';
import { withMailbox } from '../app';
import { ApiError } from '../http/envelope';
import { queryValue, type Handler } from '../http/types';
import { signOAuthState, signSessionToken, verifyOAuthState } from '../middleware/auth';
import { runInitialSync } from '../sync';

/** GET /api/v1/auth/google/start: 302 to Google's consent page with a signed, 10-minute `state`. */
export function startHandler(getApp: () => App): Handler {
  return async () => {
    const app = getApp();
    const state = signOAuthState(app.config.jwtSecret, app.now());
    return { status: 302, headers: { Location: app.oauth.authorizationUrl(state) } };
  };
}

/**
 * GET /api/v1/auth/google/callback: verifies `state`, exchanges the code, stores encrypted tokens, registers the
 * watch, runs the 50-message initial sync, then redirects to FRONTEND_URL/#token=<jwt>. Errors are JSON, never redirects.
 */
export function callbackHandler(getApp: () => App): Handler {
  return async (req) => {
    const app = getApp();
    verifyOAuthState(queryValue(req, 'state'), app.config.jwtSecret, app.now());

    const googleError = queryValue(req, 'error');
    if (googleError) {
      if (googleError === 'access_denied') throw new ApiError('OAUTH_SCOPE_DENIED', 'Mailbox access was not granted.');
      throw new ApiError('OAUTH_CODE_INVALID', 'Google reported an error during sign-in.');
    }
    const code = queryValue(req, 'code');
    if (!code) throw new ApiError('OAUTH_CODE_INVALID', 'The authorization code is missing.');

    const { user } = await app.oauth.completeCallback(code);
    await withMailbox(app, user, (mailbox) =>
      runInitialSync({ mailbox, messages: app.messages, users: app.users, now: app.now }, { id: user.id, googleId: user.googleId }, { label: 'INBOX' }),
    );

    const token = signSessionToken(user.id, app.config.jwtSecret, app.now());
    return { status: 302, headers: { Location: `${app.config.frontendUrl}/#token=${token}` } };
  };
}
