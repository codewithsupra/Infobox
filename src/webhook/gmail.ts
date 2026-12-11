import { createHash, timingSafeEqual } from 'node:crypto';
import type { MessagesStore } from '../db/messages';
import type { UserRecord, UsersStore } from '../db/users';
import { ProviderError } from '../providers/errors';
import type { OpenedMailbox } from '../providers/gmail/session';
import { maxCursor, runIncrementalSync, runInitialSync } from '../sync';

export interface GmailWebhookDeps {
  /** GOOGLE_PUBSUB_VERIFICATION_TOKEN. */
  verificationToken: string;
  users: Pick<UsersStore, 'findUserByEmail' | 'setReauthRequired' | 'saveSyncState'>;
  messages: MessagesStore;
  /** Opens an authorized mailbox for the account (see createMailboxOpener). */
  openMailbox: (user: UserRecord) => Pick<OpenedMailbox, 'listChanges' | 'getMessage' | 'listMessages' | 'getSyncCursor'> &
    Partial<Pick<OpenedMailbox, 'flushTokenWrites'>>;
  log?: (message: string, detail?: unknown) => void;
  now?: () => Date;
}

export interface WebhookRequest {
  /** The `token` query parameter of the push endpoint URL. */
  token: string | null | undefined;
  /** The parsed JSON body of the Pub/Sub push request. */
  body: unknown;
}

export interface WebhookResult {
  /** 200 acknowledges the notification; 401 rejects a missing or wrong verification token. */
  status: 200 | 401;
  /**
   * Work that continues after the response is sent. Never rejects. The caller must send `status` first and keep the
   * function alive until this settles (on Vercel: pass it to waitUntil), or the work may be cut off.
   */
  processing: Promise<void>;
}

export interface Notification {
  emailAddress: string;
  historyId: string;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Constant-time comparison; an unset expected token rejects everything. */
export function verifyToken(provided: string | null | undefined, expected: string): boolean {
  if (!expected || !provided) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

/** Extracts and validates { emailAddress, historyId } from a Pub/Sub push envelope. Throws on anything malformed. */
export function decodeNotification(body: unknown): Notification {
  const message = (body as { message?: { data?: unknown } } | null)?.message;
  if (!message || typeof message.data !== 'string' || message.data === '') {
    throw new Error('push envelope has no message.data');
  }
  // Node's base64 decoder accepts both the standard and the URL-safe alphabet.
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(message.data, 'base64').toString('utf8'));
  } catch {
    throw new Error('message.data is not base64-encoded JSON');
  }
  const { emailAddress, historyId } = (payload ?? {}) as { emailAddress?: unknown; historyId?: unknown };
  if (typeof emailAddress !== 'string' || emailAddress === '') {
    throw new Error('notification has no emailAddress');
  }
  const cursor = typeof historyId === 'number' && Number.isSafeInteger(historyId) ? String(historyId) : historyId;
  if (typeof cursor !== 'string' || !/^\d+$/.test(cursor)) {
    throw new Error('notification has no valid historyId');
  }
  return { emailAddress, historyId: cursor };
}

/**
 * Handles a Pub/Sub push. Authenticates, then answers 200 at once and returns the processing as a background promise:
 * the acknowledgement never waits on Gmail. Consequence: a failure during processing cannot trigger a Pub/Sub retry.
 * It is recovered by the next notification (the stored history_id has not advanced, so that delta covers it)
 * and by the daily fallback sync.
 */
export function handleGmailPush(deps: GmailWebhookDeps, request: WebhookRequest): WebhookResult {
  const log = deps.log ?? ((message, detail) => console.error(message, detail ?? ''));
  if (!verifyToken(request.token, deps.verificationToken)) {
    return { status: 401, processing: Promise.resolve() };
  }
  const processing = processNotification(deps, request.body).catch((err: unknown) => {
    log('gmail webhook processing failed', err);
  });
  return { status: 200, processing };
}

/** Everything after the acknowledgement. Exported for tests; handleGmailPush wraps it so it never rejects. */
export async function processNotification(deps: GmailWebhookDeps, body: unknown): Promise<void> {
  const log = deps.log ?? ((message, detail) => console.error(message, detail ?? ''));

  let notification: Notification;
  try {
    notification = decodeNotification(body);
  } catch (err) {
    log('ignoring malformed push notification', err instanceof Error ? err.message : err);
    return;
  }

  const user = await deps.users.findUserByEmail(notification.emailAddress);
  if (!user) {
    log('push notification for an unknown account', notification.emailAddress);
    return;
  }
  if (user.reauthRequired) {
    log('skipping push for an account that needs to sign in again', user.googleId);
    return;
  }

  const syncUser = { id: user.id, googleId: user.googleId };
  const stored = user.historyId;
  // Already at or past this notification (a duplicate, an out-of-order one, or the notification sent when the
  // watch was registered): nothing new to fetch.
  if (stored && maxCursor(stored, notification.historyId) === stored) return;

  const mailbox = deps.openMailbox(user);
  try {
    const syncDeps = { mailbox, messages: deps.messages, users: deps.users, now: deps.now, fallbackLabel: 'INBOX' };
    if (!stored) {
      await runInitialSync(syncDeps, syncUser, { label: 'INBOX' });
    } else {
      const result = await runIncrementalSync(syncDeps, syncUser, stored, notification.historyId);
      log('gmail delta applied', { user: user.googleId, ...result });
    }
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'token_revoked') {
      await deps.users.setReauthRequired(user.googleId, true);
    }
    throw err;
  } finally {
    await mailbox.flushTokenWrites?.();
  }
}
