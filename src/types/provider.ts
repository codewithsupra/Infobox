/**
 * Provider abstraction for the VibeMail Engine (build unit 1).
 *
 * Every email provider implements EmailProvider. This file is type-only and
 * provider-agnostic: no provider SDK types or provider-specific identifiers
 * appear here. Providers map their own concepts onto these shapes.
 */

/** Identifies an implementation, e.g. the one registered for a given account. */
export type ProviderId = string;

export interface EmailAddress {
  name: string | null;
  email: string;
}

/** A message in provider-neutral form. Timestamps are ISO 8601 UTC strings. */
export interface ProviderMessage {
  id: string;
  threadId: string;
  /** Opaque per-message change marker; never interpreted outside the provider. */
  syncCursor: string;
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string | null;
  /** The message's own Date header, if present and parseable. */
  date: string | null;
  /** The RFC 5322 Message-ID header value, including angle brackets. */
  messageIdHeader: string | null;
  inReplyTo: string | null;
  text: string | null;
  html: string | null;
  snippet: string;
  /** The provider's label or folder identifiers, passed through uninterpreted. */
  labels: string[];
  isRead: boolean;
  /** Starred / flagged by the user. */
  isStarred: boolean;
  /** When the mailbox received the message; the sort key for listings. */
  receivedAt: string;
  sizeBytes: number;
}

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page, or null when there are no more. */
  nextCursor: string | null;
}

/** Client configuration for the provider's OAuth2 flow. */
export interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface TokenSet {
  accessToken: string;
  /** Null when the provider did not issue one in this exchange. */
  refreshToken: string | null;
  /** ISO 8601 expiry of the access token, if known. */
  expiresAt: string | null;
  /** Scopes actually granted. */
  scopes: string[];
}

/** Who the authenticated account is, as reported by the provider. */
export interface AccountIdentity {
  /** The provider's stable user identifier. */
  externalId: string;
  email: string;
}

export interface ExchangeResult {
  tokens: TokenSet;
  identity: AccountIdentity;
}

export interface ListMessagesQuery {
  limit: number;
  cursor?: string;
  /** Restrict to messages carrying this label or folder identifier. */
  label?: string;
  unreadOnly?: boolean;
}

export interface SendInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  /** At least one of text or html is required. */
  text?: string;
  html?: string;
  /** Reply into an existing thread. */
  threadId?: string;
  /** Message-ID header value of the message being replied to. */
  inReplyTo?: string;
}

/** The state of one message after a read-state change. */
export interface ReadStateResult {
  id: string;
  labels: string[];
  isRead: boolean;
}

/** Message identifiers that changed since a sync cursor. */
export interface ChangeSet {
  added: string[];
  /** Messages whose labels or read state changed. */
  changed: string[];
  deleted: string[];
  /** Store this and pass it to the next listChanges call. */
  nextSyncCursor: string;
}

/** Result of subscribing to (or renewing) change notifications. */
export interface WatchRegistration {
  /** ISO 8601 time after which notifications stop unless renewed. */
  expiresAt: string;
  /** The cursor from which notified changes will be reported. */
  syncCursor: string;
}

export type ProviderErrorKind =
  | 'token_revoked'
  | 'rate_limited'
  | 'upstream'
  | 'not_found'
  | 'cursor_expired'
  | 'invalid_request'
  | 'auth_code_invalid'
  | 'scope_denied';

/** Shape of every failure a provider reports; see ProviderError in src/providers/errors.ts. */
export interface ProviderErrorInfo {
  kind: ProviderErrorKind;
  message: string;
  retryAfterSeconds?: number;
}

export interface SessionHooks {
  /** Called whenever the session obtains new tokens, so the caller can persist them. */
  onTokensUpdated(tokens: TokenSet): void | Promise<void>;
}

/**
 * Mailbox operations for one stored account. All methods throw ProviderError.
 */
export interface AccountSession {
  /** Returns complete messages, newest first. */
  listMessages(query: ListMessagesQuery): Promise<Page<ProviderMessage>>;
  getMessage(id: string): Promise<ProviderMessage>;
  /**
   * The mailbox's current change cursor. Read it BEFORE listing messages for a full sync and resume
   * listChanges from it afterwards: nothing that changes during the sync is missed.
   */
  getSyncCursor(): Promise<string>;
  /** Sends, then returns the sent message in stored form. */
  sendMessage(input: SendInput): Promise<ProviderMessage>;
  /** Marks every id read or unread; idempotent. */
  setReadState(ids: string[], read: boolean): Promise<ReadStateResult[]>;
  /** Throws kind 'cursor_expired' when the cursor is too old to resume from. */
  listChanges(sinceCursor: string): Promise<ChangeSet>;
  /** Subscribes to change notifications; calling it again renews the subscription. */
  watchChanges(): Promise<WatchRegistration>;
}

/** Stateless provider: holds client configuration, creates per-account sessions. */
export interface EmailProvider {
  readonly id: ProviderId;
  /** Builds the URL that starts the authorization flow. */
  getAuthorizationUrl(input: { state: string }): string;
  /**
   * Exchanges an authorization code for tokens and the account identity.
   * Throws 'auth_code_invalid' or 'scope_denied'. A missing refresh token is not an
   * error here: tokens.refreshToken is null, and the caller decides whether that is
   * acceptable (it is, if one is already stored for the account).
   */
  exchangeCode(code: string): Promise<ExchangeResult>;
  /** Throws 'token_revoked' when the refresh token no longer works. */
  refreshAccessToken(refreshToken: string): Promise<TokenSet>;
  createSession(tokens: TokenSet, hooks: SessionHooks): AccountSession;
}

export type ProviderFactory = (config: ProviderConfig) => EmailProvider;
