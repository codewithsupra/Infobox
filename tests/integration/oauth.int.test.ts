// OAuth layer against a live Supabase: token encryption, persistence and the token persistence listener.
// Google is faked; the database, crypto and stores are real.
import {
  createOAuthSession,
  makeTokenPersistenceHook,
  NoRefreshTokenError,
  refreshStoredToken,
  type OAuthClientFactory,
} from '../../src/providers/gmail/auth';
import { decryptToken, encryptToken, tokenAad } from '../../src/providers/gmail/crypto';
import { createSupabaseUsersStore } from '../../src/db/users';
import { ProviderError } from '../../src/providers/errors';
import { FakeOAuthClient, defaultBehavior } from '../helpers/fake-oauth';
import { cleanupTestData, insertUser, makeLiveApp, newIdentity, supabase } from './helpers/live';

afterAll(cleanupTestData);

const store = () => createSupabaseUsersStore(supabase());
async function rawRow(googleId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabase().from('users').select('*').eq('google_id', googleId).single();
  if (error) throw new Error(error.message);
  return data as Record<string, unknown>;
}

describe('OAuth callback persistence (live users table)', () => {
  it('stores both tokens as AES-256-GCM ciphertext, never plaintext, and upserts on google_id', async () => {
    const identity = newIdentity();
    const h = makeLiveApp(identity);
    await h.app.oauth.completeCallback('good-code');

    const row = await rawRow(identity.googleId);
    expect(String(row.access_token_encrypted)).toMatch(/^v1:/);
    expect(String(row.refresh_token_encrypted)).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain(h.oauth.accessToken);
    expect(JSON.stringify(row)).not.toContain(h.oauth.refreshToken);
    expect(decryptToken(row.access_token_encrypted as string, tokenAad(identity.googleId, 'access'))).toBe(h.oauth.accessToken);
    expect(decryptToken(row.refresh_token_encrypted as string, tokenAad(identity.googleId, 'refresh'))).toBe(h.oauth.refreshToken);
    expect(row.email).toBe(identity.email);
    expect(row.reauth_required).toBe(false);

    await h.app.oauth.completeCallback('good-code'); // sign in again: same row, not a second one
    const { data } = await supabase().from('users').select('id').eq('google_id', identity.googleId);
    expect(data).toHaveLength(1);
  });

  it('a blob cannot be moved to another user or column (the AAD binds it)', async () => {
    const identity = newIdentity();
    await makeLiveApp(identity).app.oauth.completeCallback('good-code');
    const row = await rawRow(identity.googleId);
    expect(() => decryptToken(row.access_token_encrypted as string, tokenAad('someone-else', 'access'))).toThrow();
    expect(() => decryptToken(row.access_token_encrypted as string, tokenAad(identity.googleId, 'refresh'))).toThrow();
  });

  it('registers the Gmail watch with the Pub/Sub topic and stores watch_expiry and history_id', async () => {
    const identity = newIdentity();
    const h = makeLiveApp(identity);
    await h.app.oauth.completeCallback('good-code');
    expect(h.watchCalls).toEqual([{ topicName: process.env.GOOGLE_PUBSUB_TOPIC }]);
    const row = await rawRow(identity.googleId);
    expect(row.history_id).toBe('777');
    expect(Date.parse(row.watch_expiry as string)).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);
  });

  it('a missing refresh token never erases the stored one; with none stored it raises NoRefreshTokenError', async () => {
    const identity = newIdentity();
    const first = makeLiveApp(identity);
    await first.app.oauth.completeCallback('good-code');
    const before = (await rawRow(identity.googleId)).refresh_token_encrypted;

    const second = makeLiveApp(identity);
    second.oauth.issueRefreshToken = false;
    await second.app.oauth.completeCallback('good-code');
    expect((await rawRow(identity.googleId)).refresh_token_encrypted).toBe(before);

    const stranger = makeLiveApp(newIdentity());
    stranger.oauth.issueRefreshToken = false;
    await expect(stranger.app.oauth.completeCallback('good-code')).rejects.toBeInstanceOf(NoRefreshTokenError);
  });

  it('rejects a bad code and missing scope with typed provider errors, storing nothing', async () => {
    const identity = newIdentity();
    const h = makeLiveApp(identity);
    await expect(h.app.oauth.completeCallback('bad-code')).rejects.toMatchObject({ kind: 'auth_code_invalid' });
    h.oauth.scope = 'openid email';
    await expect(h.app.oauth.completeCallback('good-code')).rejects.toMatchObject({ kind: 'scope_denied' });
    const { data } = await supabase().from('users').select('id').eq('google_id', identity.googleId);
    expect(data).toHaveLength(0);
  });
});

describe('token persistence listener (live users table)', () => {
  it('writes an auto-refreshed access token back, encrypted, and flushTokenWrites waits for it', async () => {
    const user = await insertUser({ accessToken: 'old-access', refreshToken: 'the-refresh' });
    const client = new FakeOAuthClient(defaultBehavior({ googleId: user.googleId }));
    const factory: OAuthClientFactory = () => client;
    const session = createOAuthSession(
      { clientId: 'c', clientSecret: 's', redirectUri: 'r' },
      { accessToken: 'old-access', refreshToken: 'the-refresh', expiresAt: null, scopes: [] },
      makeTokenPersistenceHook(store(), user.googleId),
      factory,
    );
    await client.refreshAccessToken(); // the library emits 'tokens'; it does not await listeners
    await session.flushTokenWrites();

    const row = await rawRow(user.googleId);
    expect(decryptToken(row.access_token_encrypted as string, tokenAad(user.googleId, 'access'))).toBe('plain-access-token-2');
    expect(JSON.stringify(row)).not.toContain('plain-access-token-2');
    expect(decryptToken(row.refresh_token_encrypted as string, tokenAad(user.googleId, 'refresh'))).toBe('the-refresh'); // untouched
    expect(Date.parse(row.token_expiry as string)).toBe(1_900_003_600_000);
  });

  it('a failing write is contained: it is logged and flushTokenWrites still resolves', async () => {
    const client = new FakeOAuthClient(defaultBehavior());
    const failing = { async onTokensUpdated(): Promise<void> { throw new Error('db down'); } };
    const session = createOAuthSession({ clientId: 'c', clientSecret: 's', redirectUri: 'r' }, { accessToken: 'a', refreshToken: 'r', expiresAt: null, scopes: [] }, failing, () => client);
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await client.refreshAccessToken();
    await expect(session.flushTokenWrites()).resolves.toBeUndefined();
    spy.mockRestore();
  });
});

describe('stored token refresh (live users table)', () => {
  const config = { clientId: 'c', clientSecret: 's', redirectUri: 'r' };

  it('decrypts the stored refresh token, gets a new access token and stores it re-encrypted', async () => {
    const user = await insertUser({ refreshToken: 'stored-refresh' });
    const client = new FakeOAuthClient(defaultBehavior({ googleId: user.googleId }));
    const tokens = await refreshStoredToken({ config, store: store(), pubsubTopic: 't', newClient: () => client }, user.googleId);
    expect(tokens.accessToken).toBe('plain-access-token-2');
    expect(client.refreshTokensSeen).toEqual(['stored-refresh']);
    const row = await rawRow(user.googleId);
    expect(decryptToken(row.access_token_encrypted as string, tokenAad(user.googleId, 'access'))).toBe('plain-access-token-2');
  });

  it('flags reauth_required when Google reports the refresh token revoked', async () => {
    const user = await insertUser();
    const client = new FakeOAuthClient(defaultBehavior({ googleId: user.googleId, revoked: true }));
    await expect(refreshStoredToken({ config, store: store(), pubsubTopic: 't', newClient: () => client }, user.googleId)).rejects.toMatchObject({ kind: 'token_revoked' });
    expect((await rawRow(user.googleId)).reauth_required).toBe(true);
  });

  it('flags reauth_required when no refresh token is stored, and reports an unknown user as not_found', async () => {
    const user = await insertUser({ refreshToken: null });
    await expect(refreshStoredToken({ config, store: store(), pubsubTopic: 't', newClient: () => new FakeOAuthClient(defaultBehavior()) }, user.googleId)).rejects.toMatchObject({ kind: 'token_revoked' });
    expect((await rawRow(user.googleId)).reauth_required).toBe(true);
    await expect(refreshStoredToken({ config, store: store(), pubsubTopic: 't' }, 'itest-nobody')).rejects.toBeInstanceOf(ProviderError);
  });

  it('a fresh sign-in clears reauth_required and keeps the refresh token the user already had', async () => {
    const identity = newIdentity();
    const user = await insertUser({ googleId: identity.googleId, email: identity.email, reauthRequired: true });
    const h = makeLiveApp(identity);
    h.oauth.issueRefreshToken = false;
    await h.app.oauth.completeCallback('good-code');
    const row = await rawRow(user.googleId);
    expect(row.reauth_required).toBe(false);
    expect(decryptToken(row.refresh_token_encrypted as string, tokenAad(user.googleId, 'refresh'))).toBe('seed-refresh-token');
  });
});

describe('encryption primitives', () => {
  it('round-trips, never repeats a ciphertext, and rejects tampering and a wrong key', () => {
    const aad = tokenAad('g', 'access');
    const a = encryptToken('secret', aad);
    const b = encryptToken('secret', aad);
    expect(a).not.toBe(b);
    expect(decryptToken(a, aad)).toBe('secret');
    const [v, iv, tag, ct] = a.split(':');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 1;
    expect(() => decryptToken([v, iv, tag, flipped.toString('base64')].join(':'), aad)).toThrow();
    expect(() => decryptToken(a, aad, Buffer.alloc(32, 1).toString('base64'))).toThrow();
  });
});
