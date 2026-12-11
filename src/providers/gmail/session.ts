import { ProviderError } from '../errors';
import type { UserRecord, UsersStore } from '../../db/users';
import type { AccountSession, ProviderConfig } from '../../types/provider';
import {
  createGmailApi,
  createOAuthSession,
  defaultOAuthClientFactory,
  makeTokenPersistenceHook,
  type GmailApi,
  type OAuthClientFactory,
} from './auth';
import { decryptToken, tokenAad } from './crypto';
import { listGmailChanges } from './history';
import { GmailReader } from './reader';
import { setGmailReadState } from './read-state';
import { sendGmailMessage } from './send';
import { registerWatch } from './watch';

/** The read side of a Gmail account session: list, get, sync cursor and the change feed. */
export type GmailMailbox = Pick<AccountSession, 'listMessages' | 'getMessage' | 'getSyncCursor' | 'listChanges' | 'sendMessage' | 'setReadState' | 'watchChanges'>;

export function createGmailMailbox(api: GmailApi, pubsubTopic = ''): GmailMailbox {
  const reader = new GmailReader(api);
  return {
    listMessages: (query) => reader.listMessages(query),
    getMessage: (id) => reader.getMessage(id),
    getSyncCursor: () => reader.getSyncCursor(),
    listChanges: (sinceCursor) => listGmailChanges(api, sinceCursor),
    sendMessage: (input) => sendGmailMessage(api, input),
    setReadState: (ids, read) => setGmailReadState(api, ids, read),
    watchChanges: () => registerWatch(api, pubsubTopic),
  };
}

export interface OpenedMailbox extends GmailMailbox {
  /** Await before the function returns: lets a refreshed token finish writing back to the store. */
  flushTokenWrites(): Promise<void>;
}

export interface MailboxOpenerDeps {
  config: ProviderConfig;
  users: UsersStore;
  /** GOOGLE_PUBSUB_TOPIC; needed only for watchChanges. */
  pubsubTopic?: string;
  newClient?: OAuthClientFactory;
}

/**
 * Returns a function that opens an authorized mailbox for a stored account: decrypts the stored tokens, builds
 * the googleapis client (which refreshes the access token on its own and persists it through the token hook).
 */
export function createMailboxOpener(deps: MailboxOpenerDeps): (user: UserRecord) => OpenedMailbox {
  return (user) => {
    if (!user.refreshTokenEncrypted) {
      throw new ProviderError('token_revoked', 'no refresh token is stored for this account');
    }
    const refreshToken = decryptToken(user.refreshTokenEncrypted, tokenAad(user.googleId, 'refresh'));
    const accessToken = user.accessTokenEncrypted
      ? decryptToken(user.accessTokenEncrypted, tokenAad(user.googleId, 'access'))
      : '';
    const session = createOAuthSession(
      deps.config,
      { accessToken, refreshToken, expiresAt: user.tokenExpiry, scopes: [] },
      makeTokenPersistenceHook(deps.users, user.googleId),
      deps.newClient ?? defaultOAuthClientFactory,
    );
    return { ...createGmailMailbox(createGmailApi(session.client), deps.pubsubTopic), flushTokenWrites: () => session.flushTokenWrites() };
  };
}
