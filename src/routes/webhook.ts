import type { App } from '../app';
import { ApiError } from '../http/envelope';
import { queryValue, type Handler } from '../http/types';
import { handleGmailPush } from '../webhook/gmail';

/**
 * POST /webhook/gmail: the Pub/Sub push endpoint. Answers 200 straight away (or 401 for a bad token) and hands
 * the delta sync to `background`, which the adapter passes to waitUntil.
 */
export function webhookHandler(getApp: () => App): Handler {
  return async (req) => {
    const app = getApp();
    const result = handleGmailPush(
      {
        verificationToken: app.config.pubsubVerificationToken,
        users: app.users,
        messages: app.messages,
        openMailbox: (user) => app.openMailbox(user),
        log: app.log,
        now: app.now,
      },
      { token: queryValue(req, 'token'), body: req.body },
    );
    if (result.status === 401) {
      throw new ApiError('WEBHOOK_UNAUTHENTICATED', 'The verification token is missing or incorrect.');
    }
    return { status: 200, background: result.processing };
  };
}
