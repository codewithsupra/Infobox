// Compile-time conformance fixture for build unit 1: `tsc --noEmit` fails if
// either class stops satisfying the interfaces in src/types/provider.ts.
import { ProviderError } from '../../src/providers/errors';
import type {
  AccountSession,
  ChangeSet,
  EmailProvider,
  ExchangeResult,
  ListMessagesQuery,
  Page,
  ProviderFactory,
  ProviderMessage,
  ReadStateResult,
  SendInput,
  SessionHooks,
  TokenSet,
  WatchRegistration,
} from '../../src/types/provider';

const notImplemented = (): never => {
  throw new ProviderError('upstream', 'fake provider: not implemented');
};

export class FakeSession implements AccountSession {
  listMessages(_query: ListMessagesQuery): Promise<Page<ProviderMessage>> {
    return Promise.resolve({ items: [], nextCursor: null });
  }
  getMessage(_id: string): Promise<ProviderMessage> {
    return Promise.reject(new ProviderError('not_found', 'no such message'));
  }
  getSyncCursor(): Promise<string> {
    return Promise.resolve('0');
  }
  sendMessage(_input: SendInput): Promise<ProviderMessage> {
    return Promise.resolve(notImplemented());
  }
  setReadState(ids: string[], read: boolean): Promise<ReadStateResult[]> {
    return Promise.resolve(ids.map((id) => ({ id, labels: [], isRead: read })));
  }
  listChanges(_sinceCursor: string): Promise<ChangeSet> {
    return Promise.reject(new ProviderError('cursor_expired', 'cursor too old'));
  }
  watchChanges(): Promise<WatchRegistration> {
    return Promise.resolve({ expiresAt: new Date(0).toISOString(), syncCursor: '0' });
  }
}

export class FakeProvider implements EmailProvider {
  readonly id = 'fake';
  getAuthorizationUrl(input: { state: string }): string {
    return `https://example.test/authorize?state=${encodeURIComponent(input.state)}`;
  }
  exchangeCode(_code: string): Promise<ExchangeResult> {
    return Promise.reject(new ProviderError('auth_code_invalid', 'bad code'));
  }
  refreshAccessToken(_refreshToken: string): Promise<TokenSet> {
    return Promise.reject(new ProviderError('token_revoked', 'revoked'));
  }
  createSession(_tokens: TokenSet, _hooks: SessionHooks): AccountSession {
    return new FakeSession();
  }
}

export const createFakeProvider: ProviderFactory = () => new FakeProvider();
