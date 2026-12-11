import { createSupabaseMessagesStore, type MessageReader, type MessagesStore } from './db/messages';
import { createSupabaseUsersStore, type UserRecord, type UsersStore } from './db/users';
import { loadConfig, type AppConfig } from './config';
import { ProviderError } from './providers/errors';
import { GmailAuth, handleOAuthCallback } from './providers/gmail/auth';
import { createMailboxOpener, type OpenedMailbox } from './providers/gmail/session';

/** Everything the routes depend on, so tests can swap in fakes for Gmail and Supabase. */
export interface App {
  config: AppConfig;
  users: UsersStore;
  messages: MessagesStore & MessageReader;
  oauth: {
    authorizationUrl(state: string): string;
    /** Exchanges the code, stores the encrypted tokens, registers the watch. Throws NoRefreshTokenError / ProviderError. */
    completeCallback(code: string): Promise<{ user: UserRecord }>;
  };
  openMailbox(user: UserRecord): OpenedMailbox;
  now(): Date;
  log(message: string, detail?: unknown): void;
}

export function createApp(config: AppConfig = loadConfig()): App {
  const users = createSupabaseUsersStore();
  const messages = createSupabaseMessagesStore();
  const auth = new GmailAuth(config.google);
  return {
    config,
    users,
    messages,
    oauth: {
      authorizationUrl: (state) => auth.getAuthorizationUrl({ state }),
      completeCallback: async (code) => {
        const { user } = await handleOAuthCallback({ config: config.google, store: users, pubsubTopic: config.pubsubTopic }, code);
        return { user };
      },
    },
    openMailbox: createMailboxOpener({ config: config.google, users, pubsubTopic: config.pubsubTopic }),
    now: () => new Date(),
    log: (message, detail) => console.error(message, detail ?? ''),
  };
}

let current: App | undefined;

/** The process-wide app, built from the environment on first use. */
export function getApp(): App {
  current ??= createApp();
  return current;
}

/** Tests only: install a fake app (or undefined to reset). */
export function setAppForTests(app: App | undefined): void {
  current = app;
}

/**
 * Opens the account's mailbox, runs `work`, then lets any refreshed-token write finish. A revoked token
 * flags the account so later requests and notifications skip it until the user signs in again.
 */
export async function withMailbox<T>(app: App, user: UserRecord, work: (mailbox: OpenedMailbox) => Promise<T>): Promise<T> {
  if (user.reauthRequired) {
    throw new ProviderError('token_revoked', 'the account must sign in again');
  }
  const mailbox = app.openMailbox(user);
  try {
    return await work(mailbox);
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'token_revoked') {
      await app.users.setReauthRequired(user.googleId, true);
    }
    throw err;
  } finally {
    await mailbox.flushTokenWrites();
  }
}
