import { randomBytes } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { App } from '../../../src/app';
import { loadConfig } from '../../../src/config';
import { createSupabaseMessagesStore } from '../../../src/db/messages';
import { createSupabaseUsersStore, type UserRecord } from '../../../src/db/users';
import { GmailAuth, handleOAuthCallback, type OAuthClientFactory } from '../../../src/providers/gmail/auth';
import { encryptToken, tokenAad } from '../../../src/providers/gmail/crypto';
import { FakeOAuthClient, defaultBehavior, type OAuthBehavior } from '../../helpers/fake-oauth';
import { makeMailbox, type FakeMailboxState } from '../../helpers/fakes';
import { signSessionToken } from '../../../src/middleware/auth';
import { loadSupabaseEnv } from '../env';

/** Every row this run creates carries this id, so cleanup only ever touches the run's own data. */
export const RUN_ID = randomBytes(4).toString('hex');
let counter = 0;

let client: SupabaseClient | undefined;
/** A raw service-role client for the live database (assertions and cleanup). */
export function supabase(): SupabaseClient {
  if (!client) {
    const { url, serviceKey } = loadSupabaseEnv();
    client = createClient(url, serviceKey, { auth: { persistSession: false } });
  }
  return client;
}

export function newIdentity(): { googleId: string; email: string } {
  counter += 1;
  return { googleId: `itest-${RUN_ID}-${counter}`, email: `itest-${RUN_ID}-${counter}@vibemail.test` };
}

export interface TestUserOptions {
  googleId?: string;
  email?: string;
  historyId?: string | null;
  watchExpiry?: string | null;
  lastSyncedAt?: string | null;
  reauthRequired?: boolean;
  /** Plaintext tokens to store (encrypted before they reach the database). Null stores no refresh token. */
  accessToken?: string;
  refreshToken?: string | null;
}

/** Inserts a user row directly (encrypting tokens like the app does) and returns it. */
export async function insertUser(options: TestUserOptions = {}): Promise<UserRecord> {
  const identity = newIdentity();
  const googleId = options.googleId ?? identity.googleId;
  const row = {
    google_id: googleId,
    email: options.email ?? identity.email,
    access_token_encrypted: encryptToken(options.accessToken ?? 'seed-access-token', tokenAad(googleId, 'access')),
    refresh_token_encrypted:
      options.refreshToken === null ? null : encryptToken(options.refreshToken ?? 'seed-refresh-token', tokenAad(googleId, 'refresh')),
    token_expiry: '2030-01-01T00:00:00.000Z',
    history_id: options.historyId === undefined ? '100' : options.historyId,
    watch_expiry: options.watchExpiry === undefined ? null : options.watchExpiry,
    last_synced_at: options.lastSyncedAt === undefined ? new Date().toISOString() : options.lastSyncedAt,
    reauth_required: options.reauthRequired ?? false,
  };
  const { error } = await supabase().from('users').insert(row);
  if (error) throw new Error(`insertUser failed: ${error.message}`);
  const user = await createSupabaseUsersStore(supabase()).getUserTokens(googleId);
  if (!user) throw new Error('inserted user not found');
  return user;
}

/** Deletes this run's users (their messages go with them through ON DELETE CASCADE). */
export async function cleanupTestData(): Promise<void> {
  const { error } = await supabase().from('users').delete().like('google_id', `itest-${RUN_ID}-%`);
  if (error) throw new Error(`cleanup failed: ${error.message}`);
}

export const JWT_SECRET_FOR_TESTS = (): string => process.env.JWT_SECRET as string;

export function bearerFor(userId: string, now: Date = new Date()): string {
  return `Bearer ${signSessionToken(userId, JWT_SECRET_FOR_TESTS(), now)}`;
}

export interface LiveHarness {
  app: App;
  /** Controls what the fake Gmail does (messages in the mailbox, failures, calls made). */
  mailbox: FakeMailboxState;
  /** Controls what the fake Google OAuth returns. */
  oauth: OAuthBehavior;
  /** Every OAuth client the app created, in order. */
  clients: FakeOAuthClient[];
  /** Calls made to the fake users.watch. */
  watchCalls: Array<{ topicName: string }>;
  clock: { value: Date | null };
  logs: string[];
  /**
   * Google ids the daily renewal job may see. The job lists every due account in the database, so it is always limited
   * to this run's own users (never a real account on a shared database); tests narrow it further to the users they made.
   */
  cronScope: string[] | null;
}

/**
 * The real app wiring (real Supabase stores, real config, real crypto, real JWTs) with only Google replaced by fakes.
 * `identity` is the Google account the fake OAuth reports.
 */
export function makeLiveApp(identity: { googleId: string; email: string } = newIdentity()): LiveHarness {
  const config = loadConfig();
  const users = createSupabaseUsersStore(supabase());
  const messages = createSupabaseMessagesStore(supabase());
  const mailbox: FakeMailboxState = { inbox: [], calls: [], sent: [], flushes: 0 };
  const oauth = defaultBehavior({ googleId: identity.googleId, email: identity.email });
  const clients: FakeOAuthClient[] = [];
  const watchCalls: Array<{ topicName: string }> = [];
  const clock: { value: Date | null } = { value: null };
  const logs: string[] = [];
  const cronScope: { value: string[] | null } = { value: null };

  const newClient: OAuthClientFactory = () => {
    const created = new FakeOAuthClient(oauth);
    clients.push(created);
    return created;
  };
  const gmailApi = () => ({
    users: {
      watch: async (params: { requestBody: { topicName: string } }) => {
        watchCalls.push({ topicName: params.requestBody.topicName });
        return { data: { historyId: '777', expiration: String(Date.now() + 7 * 24 * 3600 * 1000) } };
      },
    },
  });

  const scopedUsers: typeof users = {
    ...users,
    listUsersNeedingSync: async (before) =>
      (await users.listUsersNeedingSync(before)).filter(
        (u) => u.googleId.startsWith(`itest-${RUN_ID}-`) && (cronScope.value === null || cronScope.value.includes(u.googleId)),
      ),
    listUsersNeedingWatchRenewal: async (before) =>
      (await users.listUsersNeedingWatchRenewal(before)).filter(
        (u) => u.googleId.startsWith(`itest-${RUN_ID}-`) && (cronScope.value === null || cronScope.value.includes(u.googleId)),
      ),
  };
  const app: App = {
    config,
    users: scopedUsers,
    messages,
    oauth: {
      authorizationUrl: (state) => new GmailAuth(config.google, newClient).getAuthorizationUrl({ state }),
      completeCallback: async (code) => {
        const { user } = await handleOAuthCallback(
          { config: config.google, store: users, pubsubTopic: config.pubsubTopic, newClient, gmailApi },
          code,
        );
        return { user };
      },
    },
    openMailbox: (user) => makeMailbox(mailbox, user),
    now: () => clock.value ?? new Date(),
    log: (message, detail) => logs.push(`${message} ${typeof detail === 'string' ? detail : ''}`.trim()),
  };
  return {
    app,
    mailbox,
    oauth,
    clients,
    watchCalls,
    clock,
    logs,
    get cronScope() {
      return cronScope.value;
    },
    set cronScope(value: string[] | null) {
      cronScope.value = value;
    },
  };
}
