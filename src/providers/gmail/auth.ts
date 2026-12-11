import { google } from 'googleapis';
import { ProviderError } from '../errors';
import type { UsersStore, UserRecord, TokenUpdate } from '../../db/users';
import type {
  EmailProvider,
  ExchangeResult,
  ProviderConfig,
  SessionHooks,
  TokenSet,
  WatchRegistration,
} from '../../types/provider';
import { decryptToken, encryptToken, tokenAad } from './crypto';
import { isInvalidGrant, mapGoogleError } from './map-error';
import type { GmailHistoryApi } from './history';
import type { GmailMessagesApi } from './reader';
import type { GmailModifyApi } from './read-state';
import type { GmailSendApi } from './send';
import { registerWatch, type GmailWatchApi } from './watch';

export const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const SCOPES = [GMAIL_MODIFY_SCOPE, 'openid', 'email'];

export interface OAuthCredentials {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  id_token?: string | null;
  scope?: string;
}

/** The slice of the googleapis OAuth2 client used here. The real client satisfies it; tests supply a fake. */
export interface OAuth2ClientLike {
  generateAuthUrl(opts: {
    access_type: 'offline';
    prompt: string;
    scope: string[];
    state: string;
  }): string;
  getToken(code: string): Promise<{ tokens: OAuthCredentials }>;
  verifyIdToken(opts: {
    idToken: string;
    audience: string;
  }): Promise<{ getPayload(): { sub: string; email?: string } | undefined }>;
  setCredentials(credentials: OAuthCredentials): void;
  refreshAccessToken(): Promise<{ credentials: OAuthCredentials }>;
  on(event: 'tokens', listener: (tokens: OAuthCredentials) => void): unknown;
}

export type OAuthClientFactory = (config: ProviderConfig) => OAuth2ClientLike;

export const defaultOAuthClientFactory: OAuthClientFactory = (config) =>
  new google.auth.OAuth2(config.clientId, config.clientSecret, config.redirectUri);

/** Builds the Gmail API for an authorized client. The real client is what the factory returns in production. */
/** Every Gmail API call the engine makes. */
export type GmailApi = GmailWatchApi & GmailMessagesApi & GmailHistoryApi & GmailSendApi & GmailModifyApi;

export function createGmailApi(client: OAuth2ClientLike): GmailApi {
  const auth = client as unknown as Parameters<typeof google.gmail>[0]['auth'];
  return google.gmail({ version: 'v1', auth }) as unknown as GmailApi;
}

function toTokenSet(credentials: OAuthCredentials, fallback?: TokenSet): TokenSet {
  const accessToken = credentials.access_token ?? fallback?.accessToken;
  if (!accessToken) {
    throw new ProviderError('upstream', 'provider returned no access token');
  }
  return {
    accessToken,
    refreshToken: credentials.refresh_token ?? null,
    expiresAt: typeof credentials.expiry_date === 'number' ? new Date(credentials.expiry_date).toISOString() : null,
    scopes: credentials.scope ? credentials.scope.split(' ').filter(Boolean) : (fallback?.scopes ?? []),
  };
}

/** Stateless Gmail OAuth: the auth methods of the provider interface. */
export class GmailAuth implements Pick<EmailProvider, 'id' | 'getAuthorizationUrl' | 'exchangeCode' | 'refreshAccessToken'> {
  readonly id = 'gmail';

  constructor(
    private readonly config: ProviderConfig,
    private readonly newClient: OAuthClientFactory = defaultOAuthClientFactory,
  ) {}

  getAuthorizationUrl(input: { state: string }): string {
    return this.newClient(this.config).generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: SCOPES,
      state: input.state,
    });
  }

  async exchangeCode(code: string): Promise<ExchangeResult> {
    const client = this.newClient(this.config);
    let credentials: OAuthCredentials;
    try {
      ({ tokens: credentials } = await client.getToken(code));
    } catch (err) {
      if (isInvalidGrant(err)) {
        throw new ProviderError('auth_code_invalid', 'authorization code was rejected', { cause: err });
      }
      throw mapGoogleError(err);
    }

    const granted = credentials.scope ? credentials.scope.split(' ') : [];
    if (!granted.includes(GMAIL_MODIFY_SCOPE)) {
      throw new ProviderError('scope_denied', 'the required mailbox permission was not granted');
    }
    if (!credentials.id_token) {
      throw new ProviderError('upstream', 'provider returned no identity token');
    }

    let payload: { sub: string; email?: string } | undefined;
    try {
      const ticket = await client.verifyIdToken({ idToken: credentials.id_token, audience: this.config.clientId });
      payload = ticket.getPayload();
    } catch (err) {
      throw mapGoogleError(err);
    }
    if (!payload?.sub) {
      throw new ProviderError('upstream', 'identity token had no subject');
    }

    return {
      tokens: toTokenSet(credentials),
      identity: { externalId: payload.sub, email: payload.email ?? '' },
    };
  }

  async refreshAccessToken(refreshToken: string): Promise<TokenSet> {
    const client = this.newClient(this.config);
    client.setCredentials({ refresh_token: refreshToken });
    try {
      const { credentials } = await client.refreshAccessToken();
      const tokens = toTokenSet(credentials);
      return { ...tokens, refreshToken: credentials.refresh_token ?? refreshToken };
    } catch (err) {
      throw mapGoogleError(err);
    }
  }
}

export interface OAuthSession {
  client: OAuth2ClientLike;
  /** Resolves once every token write triggered by an auto-refresh has landed (call before a serverless function returns). */
  flushTokenWrites(): Promise<void>;
}

/**
 * Builds an authorized client for stored tokens. When the googleapis client auto-refreshes the access token
 * it emits 'tokens'; the listener passes them to `hooks.onTokensUpdated`. The library does not await listeners,
 * so writes are tracked and exposed through flushTokenWrites, and a failed write is logged, never unhandled.
 */
export function createOAuthSession(
  config: ProviderConfig,
  tokens: TokenSet,
  hooks: SessionHooks,
  newClient: OAuthClientFactory = defaultOAuthClientFactory,
): OAuthSession {
  const client = newClient(config);
  client.setCredentials({
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    expiry_date: tokens.expiresAt ? Date.parse(tokens.expiresAt) : null,
  });

  const pending = new Set<Promise<void>>();
  client.on('tokens', (credentials) => {
    const write: Promise<void> = Promise.resolve()
      .then(() => hooks.onTokensUpdated(toTokenSet(credentials, tokens)))
      .catch((err: unknown) => {
        console.error('failed to persist refreshed tokens', err);
      })
      .finally(() => {
        pending.delete(write);
      });
    pending.add(write);
  });

  return {
    client,
    async flushTokenWrites() {
      while (pending.size > 0) {
        await Promise.allSettled([...pending]);
      }
    },
  };
}

/** The token persistence listener: encrypts refreshed tokens and writes them back via updateUserTokens. */
export function makeTokenPersistenceHook(store: UsersStore, googleId: string): SessionHooks {
  return {
    async onTokensUpdated(tokens) {
      const update: TokenUpdate = {
        accessTokenEncrypted: encryptToken(tokens.accessToken, tokenAad(googleId, 'access')),
        tokenExpiry: tokens.expiresAt,
      };
      if (tokens.refreshToken) {
        update.refreshTokenEncrypted = encryptToken(tokens.refreshToken, tokenAad(googleId, 'refresh'));
      }
      await store.updateUserTokens(googleId, update);
    },
  };
}

export interface GmailAuthDeps {
  config: ProviderConfig;
  store: UsersStore;
  /** GOOGLE_PUBSUB_TOPIC */
  pubsubTopic: string;
  newClient?: OAuthClientFactory;
  gmailApi?: (client: OAuth2ClientLike) => GmailWatchApi;
}

/** Raised when Google issued no refresh token and none is stored; the route maps it to OAUTH_NO_REFRESH_TOKEN. */
export class NoRefreshTokenError extends Error {
  constructor() {
    super('no refresh token was issued and none is stored for this account');
    this.name = 'NoRefreshTokenError';
  }
}

export interface OAuthCallbackResult {
  user: UserRecord;
  /** Null when registering the watch failed; the daily maintenance job retries it. */
  watch: WatchRegistration | null;
}

/**
 * Completes the OAuth callback: exchanges the code, encrypts and stores the tokens (upsert on google_id),
 * then registers the Gmail watch and stores watch_expiry and history_id. A watch failure is logged and does
 * not fail the login.
 */
export async function handleOAuthCallback(deps: GmailAuthDeps, code: string): Promise<OAuthCallbackResult> {
  const auth = new GmailAuth(deps.config, deps.newClient);
  const { tokens, identity } = await auth.exchangeCode(code);
  const googleId = identity.externalId;

  const existing = await deps.store.getUserTokens(googleId);
  if (!tokens.refreshToken && !existing?.refreshTokenEncrypted) {
    throw new NoRefreshTokenError();
  }

  const user = await deps.store.upsertUser({
    googleId,
    email: identity.email || null,
    accessTokenEncrypted: encryptToken(tokens.accessToken, tokenAad(googleId, 'access')),
    refreshTokenEncrypted: tokens.refreshToken ? encryptToken(tokens.refreshToken, tokenAad(googleId, 'refresh')) : null,
    tokenExpiry: tokens.expiresAt,
  });

  let watch: WatchRegistration | null;
  try {
    const refreshToken =
      tokens.refreshToken ?? decryptToken(existing?.refreshTokenEncrypted as string, tokenAad(googleId, 'refresh'));
    const session = createOAuthSession(
      deps.config,
      { ...tokens, refreshToken },
      makeTokenPersistenceHook(deps.store, googleId),
      deps.newClient,
    );
    const api = (deps.gmailApi ?? createGmailApi)(session.client);
    watch = await registerWatch(api, deps.pubsubTopic);
    await session.flushTokenWrites();
    await deps.store.saveWatch(googleId, { watchExpiry: watch.expiresAt, historyId: watch.syncCursor });
  } catch (err) {
    watch = null;
    console.error('registering the mailbox watch failed; the daily job will retry', err);
  }

  return { user, watch };
}

/**
 * Refreshes the access token from the stored (encrypted) refresh token and stores the new token re-encrypted.
 * A revoked refresh token sets reauth_required and throws ProviderError('token_revoked').
 */
export async function refreshStoredToken(deps: GmailAuthDeps, googleId: string): Promise<TokenSet> {
  const user = await deps.store.getUserTokens(googleId);
  if (!user) {
    throw new ProviderError('not_found', 'no stored account for this user');
  }
  if (!user.refreshTokenEncrypted) {
    await deps.store.setReauthRequired(googleId, true);
    throw new ProviderError('token_revoked', 'no refresh token is stored for this account');
  }

  const refreshToken = decryptToken(user.refreshTokenEncrypted, tokenAad(googleId, 'refresh'));
  const auth = new GmailAuth(deps.config, deps.newClient);
  let tokens: TokenSet;
  try {
    tokens = await auth.refreshAccessToken(refreshToken);
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'token_revoked') {
      await deps.store.setReauthRequired(googleId, true);
    }
    throw err;
  }

  const update: TokenUpdate = {
    accessTokenEncrypted: encryptToken(tokens.accessToken, tokenAad(googleId, 'access')),
    tokenExpiry: tokens.expiresAt,
  };
  if (tokens.refreshToken && tokens.refreshToken !== refreshToken) {
    update.refreshTokenEncrypted = encryptToken(tokens.refreshToken, tokenAad(googleId, 'refresh'));
  }
  await deps.store.updateUserTokens(googleId, update);
  return tokens;
}
