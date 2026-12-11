import { EventEmitter } from 'node:events';
import type { OAuth2ClientLike, OAuthCredentials } from '../../src/providers/gmail/auth';

export interface OAuthBehavior {
  /** Scope string returned by getToken. */
  scope: string;
  /** Whether getToken includes a refresh token. */
  issueRefreshToken: boolean;
  /** When true, refreshAccessToken rejects with invalid_grant. */
  revoked: boolean;
  /** The identity returned by verifyIdToken. */
  googleId: string;
  email: string;
  /** Plaintext tokens the fake Google hands out (so tests can assert they never appear in the database). */
  accessToken: string;
  refreshToken: string;
}

export const MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

export function defaultBehavior(overrides: Partial<OAuthBehavior> = {}): OAuthBehavior {
  return {
    scope: `${MODIFY_SCOPE} openid email`,
    issueRefreshToken: true,
    revoked: false,
    googleId: 'google-user-1',
    email: 'user@example.test',
    accessToken: 'plain-access-token-1',
    refreshToken: 'plain-refresh-token-1',
    ...overrides,
  };
}

/** A stand-in for googleapis' OAuth2Client: no network, deterministic tokens, emits 'tokens' on refresh. */
export class FakeOAuthClient extends EventEmitter implements OAuth2ClientLike {
  credentials: OAuthCredentials = {};
  refreshTokensSeen: Array<string | null | undefined> = [];
  constructor(readonly behavior: OAuthBehavior) {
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
    if (code === 'upstream-down') {
      throw Object.assign(new Error('backend error'), { response: { status: 503, data: {} } });
    }
    return {
      tokens: {
        access_token: this.behavior.accessToken,
        ...(this.behavior.issueRefreshToken ? { refresh_token: this.behavior.refreshToken } : {}),
        expiry_date: 1_900_000_000_000,
        id_token: 'id-token',
        scope: this.behavior.scope,
      },
    };
  }
  async verifyIdToken(): Promise<{ getPayload(): { sub: string; email?: string } | undefined }> {
    return { getPayload: () => ({ sub: this.behavior.googleId, email: this.behavior.email }) };
  }
  setCredentials(credentials: OAuthCredentials): void {
    this.credentials = { ...this.credentials, ...credentials };
  }
  async refreshAccessToken(): Promise<{ credentials: OAuthCredentials }> {
    this.refreshTokensSeen.push(this.credentials.refresh_token);
    if (this.behavior.revoked) {
      throw Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
    }
    const credentials: OAuthCredentials = { access_token: 'plain-access-token-2', expiry_date: 1_900_003_600_000 };
    this.credentials = { ...this.credentials, ...credentials };
    this.emit('tokens', credentials);
    return { credentials };
  }
}
