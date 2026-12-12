// Build unit 2 (Gmail OAuth layer). Run with `npm test`.
// googleapis and Supabase are replaced by fakes, so this needs no network, credentials or database.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  createOAuthSession,
  GmailAuth,
  GMAIL_MODIFY_SCOPE,
  handleOAuthCallback,
  makeTokenPersistenceHook,
  NoRefreshTokenError,
  refreshStoredToken,
  type GmailAuthDeps,
  type OAuth2ClientLike,
  type OAuthCredentials,
} from '../../src/providers/gmail/auth';
import { decryptToken, encryptToken, tokenAad } from '../../src/providers/gmail/crypto';
import { ProviderError } from '../../src/providers/errors';
import type { GmailWatchApi } from '../../src/providers/gmail/watch';
import type { TokenUpdate, UserRecord, UsersStore } from '../../src/db/users';

process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
const CONFIG = { clientId: 'client-id', clientSecret: 'client-secret', redirectUri: 'http://localhost:3000/cb' };
const TOPIC = 'projects/test-project/topics/test-topic';
const GOOGLE_ID = 'google-user-1';

// ---- fakes -----------------------------------------------------------------------------------

interface Behavior {
  /** Scope string returned by getToken. */
  scope: string;
  /** Whether getToken includes a refresh token. */
  issueRefreshToken: boolean;
  /** When true, refreshAccessToken rejects with invalid_grant. */
  revoked: boolean;
}

class FakeClient extends EventEmitter implements OAuth2ClientLike {
  credentials: OAuthCredentials = {};
  refreshTokensSeen: Array<string | null | undefined> = [];
  constructor(private readonly behavior: Behavior) {
    super();
  }
  generateAuthUrl(opts: { access_type: 'offline'; prompt: string; scope: string[]; state: string }): string {
    return `https://accounts.example.test/auth?${new URLSearchParams({
      access_type: opts.access_type,
      prompt: opts.prompt,
      scope: opts.scope.join(' '),
      state: opts.state,
    }).toString()}`;
  }
  async getToken(code: string): Promise<{ tokens: OAuthCredentials }> {
    if (code === 'bad-code') {
      throw Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    }
    return {
      tokens: {
        access_token: 'access-1',
        ...(this.behavior.issueRefreshToken ? { refresh_token: 'refresh-1' } : {}),
        expiry_date: 1_900_000_000_000,
        id_token: 'id-token',
        scope: this.behavior.scope,
      },
    };
  }
  async verifyIdToken(): Promise<{ getPayload(): { sub: string; email?: string } | undefined }> {
    return { getPayload: () => ({ sub: GOOGLE_ID, email: 'user@example.test' }) };
  }
  setCredentials(credentials: OAuthCredentials): void {
    this.credentials = { ...this.credentials, ...credentials };
  }
  async refreshAccessToken(): Promise<{ credentials: OAuthCredentials }> {
    this.refreshTokensSeen.push(this.credentials.refresh_token);
    if (this.behavior.revoked) {
      throw Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    }
    const credentials: OAuthCredentials = { access_token: 'access-2', expiry_date: 1_900_003_600_000 };
    this.credentials = { ...this.credentials, ...credentials };
    this.emit('tokens', credentials);
    return { credentials };
  }
}

class MemoryUsersStore implements UsersStore {
  readonly rows = new Map<string, UserRecord>();
  upsertCount = 0;
  constructor(private readonly writeDelayMs = 0) {}

  private async delay(): Promise<void> {
    if (this.writeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.writeDelayMs));
  }
  async upsertUser(input: Parameters<UsersStore['upsertUser']>[0]): Promise<UserRecord> {
    this.upsertCount += 1;
    const existing = this.rows.get(input.googleId);
    const row: UserRecord = {
      id: existing?.id ?? `uuid-${this.rows.size + 1}`,
      googleId: input.googleId,
      email: input.email,
      accessTokenEncrypted: input.accessTokenEncrypted,
      refreshTokenEncrypted: input.refreshTokenEncrypted ?? existing?.refreshTokenEncrypted ?? null,
      tokenExpiry: input.tokenExpiry,
      historyId: existing?.historyId ?? null,
      watchExpiry: existing?.watchExpiry ?? null,
      reauthRequired: false,
      lastSyncedAt: null,
    };
    this.rows.set(input.googleId, row);
    return row;
  }
  async getUserTokens(googleId: string): Promise<UserRecord | null> {
    return this.rows.get(googleId) ?? null;
  }
  async updateUserTokens(googleId: string, update: TokenUpdate): Promise<void> {
    await this.delay();
    const row = this.rows.get(googleId);
    assert.ok(row, 'updateUserTokens on a missing user');
    this.rows.set(googleId, {
      ...row,
      ...(update.accessTokenEncrypted !== undefined ? { accessTokenEncrypted: update.accessTokenEncrypted } : {}),
      ...(update.refreshTokenEncrypted !== undefined ? { refreshTokenEncrypted: update.refreshTokenEncrypted } : {}),
      ...(update.tokenExpiry !== undefined ? { tokenExpiry: update.tokenExpiry } : {}),
    });
  }
  async saveWatch(googleId: string, watch: { watchExpiry: string; historyId: string }): Promise<void> {
    const row = this.rows.get(googleId);
    assert.ok(row, 'saveWatch on a missing user');
    this.rows.set(googleId, { ...row, watchExpiry: watch.watchExpiry, historyId: watch.historyId });
  }
  async saveWatchExpiry(): Promise<void> {
    throw new Error('not used');
  }

  async listUsersNeedingSync(): Promise<UserRecord[]> {
    return [];
  }
  async listUsersNeedingWatchRenewal(): Promise<UserRecord[]> {
    throw new Error('not used');
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    for (const row of this.rows.values()) if (row.id === id) return row;
    return null;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    for (const row of this.rows.values()) {
      if (row.email?.toLowerCase() === email.toLowerCase()) return row;
    }
    return null;
  }

  async saveSyncState(googleId: string, state: { historyId: string; syncedAt: string }): Promise<void> {
    const row = this.rows.get(googleId);
    assert.ok(row, 'saveSyncState on a missing user');
    this.rows.set(googleId, { ...row, historyId: state.historyId });
  }
  async setReauthRequired(googleId: string, required: boolean): Promise<void> {
    const row = this.rows.get(googleId);
    assert.ok(row, 'setReauthRequired on a missing user');
    this.rows.set(googleId, { ...row, reauthRequired: required });
  }
}

function makeWatchApi(fail = false): { api: GmailWatchApi; calls: Array<{ userId: string; topicName: string }> } {
  const calls: Array<{ userId: string; topicName: string }> = [];
  const api: GmailWatchApi = {
    users: {
      async watch(params) {
        calls.push({ userId: params.userId, topicName: params.requestBody.topicName });
        if (fail) throw Object.assign(new Error('topic not found'), { response: { status: 404 } });
        return { data: { historyId: '777', expiration: '1900000000000' } };
      },
    },
  };
  return { api, calls };
}

function makeDeps(
  store: UsersStore,
  behavior: Partial<Behavior> = {},
  gmailApi?: GmailAuthDeps['gmailApi'],
): { deps: GmailAuthDeps; clients: FakeClient[] } {
  const clients: FakeClient[] = [];
  const full: Behavior = { scope: `openid email ${GMAIL_MODIFY_SCOPE}`, issueRefreshToken: true, revoked: false, ...behavior };
  const deps: GmailAuthDeps = {
    config: CONFIG,
    store,
    pubsubTopic: TOPIC,
    newClient: () => {
      const client = new FakeClient(full);
      clients.push(client);
      return client;
    },
    gmailApi,
  };
  return { deps, clients };
}

// ---- checks ----------------------------------------------------------------------------------

const check = (name: string, run: () => Promise<void>): void => {
  it(name, run);
};

check('1. consent URL requests offline access, consent prompt, the three scopes and the state', async () => {
  const { deps } = makeDeps(new MemoryUsersStore());
  const url = new URL(new GmailAuth(CONFIG, deps.newClient).getAuthorizationUrl({ state: 'state-123' }));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('state'), 'state-123');
  assert.deepEqual(url.searchParams.get('scope')?.split(' '), [GMAIL_MODIFY_SCOPE, 'openid', 'email']);
});

check('2a. code exchange returns tokens and identity', async () => {
  const { deps } = makeDeps(new MemoryUsersStore());
  const result = await new GmailAuth(CONFIG, deps.newClient).exchangeCode('good-code');
  assert.equal(result.tokens.accessToken, 'access-1');
  assert.equal(result.tokens.refreshToken, 'refresh-1');
  assert.equal(result.identity.externalId, GOOGLE_ID);
  assert.equal(result.identity.email, 'user@example.test');
});

check('2b. missing mailbox scope -> scope_denied; rejected code -> auth_code_invalid', async () => {
  const noScope = makeDeps(new MemoryUsersStore(), { scope: 'openid email' });
  await assert.rejects(new GmailAuth(CONFIG, noScope.deps.newClient).exchangeCode('good-code'), (e: unknown) => {
    return e instanceof ProviderError && e.kind === 'scope_denied';
  });
  const { deps } = makeDeps(new MemoryUsersStore());
  await assert.rejects(new GmailAuth(CONFIG, deps.newClient).exchangeCode('bad-code'), (e: unknown) => {
    return e instanceof ProviderError && e.kind === 'auth_code_invalid';
  });
});

check('3. AES-256-GCM: round trip, random IV, and tamper / wrong key / wrong AAD / bad key all throw', async () => {
  const aad = tokenAad(GOOGLE_ID, 'refresh');
  const blob = encryptToken('s3cret-token', aad);
  assert.notEqual(blob, 's3cret-token');
  assert.ok(!blob.includes('s3cret-token'));
  assert.match(blob, /^v1:[^:]+:[^:]+:[^:]+$/);
  assert.equal(decryptToken(blob, aad), 's3cret-token');
  assert.notEqual(encryptToken('s3cret-token', aad), blob, 'IV must be random');

  const parts = blob.split(':');
  const flipped = Buffer.from(parts[3], 'base64');
  flipped[0] ^= 0xff;
  assert.throws(() => decryptToken([parts[0], parts[1], parts[2], flipped.toString('base64')].join(':'), aad));
  assert.throws(() => decryptToken(blob, tokenAad(GOOGLE_ID, 'access')), 'wrong AAD (column swap)');
  assert.throws(() => decryptToken(blob, tokenAad('someone-else', 'refresh')), 'wrong AAD (user swap)');
  assert.throws(() => decryptToken(blob, aad, randomBytes(32).toString('base64')), 'wrong key');
  assert.throws(() => encryptToken('x', aad, randomBytes(16).toString('base64')), 'short key');
  assert.throws(() => encryptToken('x', aad, 'not base64 !!'), 'malformed key');
});

check('4. callback upserts on google_id, stores ciphertext only, and a null refresh token never erases one', async () => {
  const store = new MemoryUsersStore();
  const first = await handleOAuthCallback(makeDeps(store, {}, () => makeWatchApi().api).deps, 'good-code');
  assert.equal(store.rows.size, 1);
  const row = store.rows.get(GOOGLE_ID);
  assert.ok(row?.accessTokenEncrypted && row.refreshTokenEncrypted);
  assert.ok(!JSON.stringify(row).includes('access-1') && !JSON.stringify(row).includes('refresh-1'));
  assert.equal(decryptToken(row.accessTokenEncrypted, tokenAad(GOOGLE_ID, 'access')), 'access-1');
  assert.equal(decryptToken(row.refreshTokenEncrypted, tokenAad(GOOGLE_ID, 'refresh')), 'refresh-1');
  const storedRefresh = row.refreshTokenEncrypted;

  // second login: Google issues no refresh token this time
  const second = await handleOAuthCallback(
    makeDeps(store, { issueRefreshToken: false }, () => makeWatchApi().api).deps,
    'good-code',
  );
  assert.equal(store.rows.size, 1, 'second login must update, not duplicate');
  assert.equal(store.upsertCount, 2);
  assert.equal(second.user.id, first.user.id);
  assert.equal(store.rows.get(GOOGLE_ID)?.refreshTokenEncrypted, storedRefresh, 'refresh token must survive');

  // brand-new account with no refresh token and none stored
  await assert.rejects(
    handleOAuthCallback(makeDeps(new MemoryUsersStore(), { issueRefreshToken: false }).deps, 'good-code'),
    NoRefreshTokenError,
  );
});

check('5. auto-refresh listener encrypts and writes new tokens; flushTokenWrites waits for the write', async () => {
  const store = new MemoryUsersStore(30);
  await store.upsertUser({
    googleId: GOOGLE_ID,
    email: null,
    accessTokenEncrypted: encryptToken('access-old', tokenAad(GOOGLE_ID, 'access')),
    refreshTokenEncrypted: encryptToken('refresh-1', tokenAad(GOOGLE_ID, 'refresh')),
    tokenExpiry: null,
  });
  const { deps, clients } = makeDeps(store);
  const session = createOAuthSession(
    CONFIG,
    { accessToken: 'access-old', refreshToken: 'refresh-1', expiresAt: null, scopes: [] },
    makeTokenPersistenceHook(store, GOOGLE_ID),
    deps.newClient,
  );
  const before = store.rows.get(GOOGLE_ID)?.accessTokenEncrypted;
  await session.client.refreshAccessToken(); // the fake emits 'tokens' as the real client does on auto-refresh
  assert.equal(clients.length, 1);
  assert.equal(store.rows.get(GOOGLE_ID)?.accessTokenEncrypted, before, 'write is async; not landed yet');
  await session.flushTokenWrites();
  const after = store.rows.get(GOOGLE_ID);
  assert.notEqual(after?.accessTokenEncrypted, before);
  assert.equal(decryptToken(after?.accessTokenEncrypted as string, tokenAad(GOOGLE_ID, 'access')), 'access-2');
  assert.equal(
    decryptToken(after?.refreshTokenEncrypted as string, tokenAad(GOOGLE_ID, 'refresh')),
    'refresh-1',
    'refresh token untouched by a refresh that does not re-issue one',
  );
});

check('6a. refreshStoredToken decrypts the stored refresh token, refreshes, and stores the result re-encrypted', async () => {
  const store = new MemoryUsersStore();
  await store.upsertUser({
    googleId: GOOGLE_ID,
    email: null,
    accessTokenEncrypted: encryptToken('access-old', tokenAad(GOOGLE_ID, 'access')),
    refreshTokenEncrypted: encryptToken('refresh-1', tokenAad(GOOGLE_ID, 'refresh')),
    tokenExpiry: null,
  });
  const { deps, clients } = makeDeps(store);
  const tokens = await refreshStoredToken(deps, GOOGLE_ID);
  assert.deepEqual(clients[0].refreshTokensSeen, ['refresh-1'], 'the decrypted stored refresh token was used');
  assert.equal(tokens.accessToken, 'access-2');
  const row = store.rows.get(GOOGLE_ID);
  assert.ok(!JSON.stringify(row).includes('access-2'));
  assert.equal(decryptToken(row?.accessTokenEncrypted as string, tokenAad(GOOGLE_ID, 'access')), 'access-2');
  assert.equal(decryptToken(row?.refreshTokenEncrypted as string, tokenAad(GOOGLE_ID, 'refresh')), 'refresh-1');
});

check('6b. a revoked refresh token sets reauth_required and throws token_revoked', async () => {
  const store = new MemoryUsersStore();
  await store.upsertUser({
    googleId: GOOGLE_ID,
    email: null,
    accessTokenEncrypted: encryptToken('access-old', tokenAad(GOOGLE_ID, 'access')),
    refreshTokenEncrypted: encryptToken('refresh-1', tokenAad(GOOGLE_ID, 'refresh')),
    tokenExpiry: null,
  });
  const { deps } = makeDeps(store, { revoked: true });
  await assert.rejects(refreshStoredToken(deps, GOOGLE_ID), (e: unknown) => {
    return e instanceof ProviderError && e.kind === 'token_revoked';
  });
  assert.equal(store.rows.get(GOOGLE_ID)?.reauthRequired, true);
});

check('7a. after storing tokens, users.watch runs with the Pub/Sub topic and watch_expiry + history_id are saved', async () => {
  const store = new MemoryUsersStore();
  const { api, calls } = makeWatchApi();
  const result = await handleOAuthCallback(makeDeps(store, {}, () => api).deps, 'good-code');
  assert.deepEqual(calls, [{ userId: 'me', topicName: TOPIC }]);
  const row = store.rows.get(GOOGLE_ID);
  assert.equal(row?.watchExpiry, new Date(1_900_000_000_000).toISOString());
  assert.equal(row?.historyId, '777');
  assert.equal(result.watch?.syncCursor, '777');
});

check('7b. a failing watch keeps the login and the stored tokens', async () => {
  const store = new MemoryUsersStore();
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const result = await handleOAuthCallback(makeDeps(store, {}, () => makeWatchApi(true).api).deps, 'good-code');
    assert.equal(result.watch, null);
    assert.equal(store.rows.size, 1);
    assert.ok(store.rows.get(GOOGLE_ID)?.refreshTokenEncrypted);
    assert.equal(store.rows.get(GOOGLE_ID)?.watchExpiry, null);
    assert.equal(errors.length, 1, 'the failure is logged once');
  } finally {
    console.error = original;
  }
});
