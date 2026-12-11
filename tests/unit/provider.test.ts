// Build unit 1 (provider interface). ts-jest type-checks the fake against the interfaces, so a missing or
// mistyped method fails compilation; the runtime checks below cover the error class and the neutrality rule.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProviderError } from '../../src/providers/errors';
import { createFakeProvider } from './provider.fake';

describe('provider interface (unit 1)', () => {
  it('builds an authorization URL carrying the state', () => {
    const url = new URL(createFakeProvider({ clientId: 'c', clientSecret: 's', redirectUri: 'r' }).getAuthorizationUrl({ state: 'abc' }));
    expect(url.searchParams.get('state')).toBe('abc');
  });

  it('reports failures as ProviderError with a neutral kind', async () => {
    const provider = createFakeProvider({ clientId: 'c', clientSecret: 's', redirectUri: 'r' });
    await expect(provider.refreshAccessToken('x')).rejects.toMatchObject({ name: 'ProviderError', kind: 'token_revoked' });
    const err = new ProviderError('rate_limited', 'slow down', { retryAfterSeconds: 7 });
    expect(err).toBeInstanceOf(Error);
    expect(err.retryAfterSeconds).toBe(7);
  });

  it('returns the new read state per message id', async () => {
    const session = createFakeProvider({ clientId: 'c', clientSecret: 's', redirectUri: 'r' }).createSession(
      { accessToken: 'a', refreshToken: null, expiresAt: null, scopes: [] },
      { onTokensUpdated: () => undefined },
    );
    await expect(session.setReadState(['1', '2'], true)).resolves.toEqual([
      { id: '1', labels: [], isRead: true },
      { id: '2', labels: [], isRead: true },
    ]);
  });

  it('keeps provider-specific names out of src/types/provider.ts', () => {
    const source = readFileSync(join(__dirname, '../../src/types/provider.ts'), 'utf8');
    expect(source).not.toMatch(/gmail|google|historyId|labelIds/i);
    expect(source).not.toMatch(/\b(UNREAD|INBOX|TRASH)\b/);
  });
});
