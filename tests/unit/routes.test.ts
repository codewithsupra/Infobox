import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setAppForTests } from '../../src/app';
import { ProviderError } from '../../src/providers/errors';
import { NoRefreshTokenError } from '../../src/providers/gmail/auth';
import { signOAuthState, signSessionToken } from '../../src/middleware/auth';
import { ERROR_STATUS } from '../../src/http/envelope';
import { FRONTEND, SECRET, makeHarness, makeUser, providerMessage, type Harness } from '../helpers/fakes';
import { createTestServer } from '../helpers/server';

const background: Array<Promise<unknown>> = [];
jest.mock('@vercel/functions', () => ({
  waitUntil: (promise: Promise<unknown>) => {
    background.push(promise);
  },
}));

const server = createTestServer();
let h: Harness;
const NOW = new Date('2024-05-05T00:00:30.000Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
/** Verify with the same frozen clock the app uses. */
const verifyAt = (token: string): jwt.JwtPayload => jwt.verify(token, SECRET, { algorithms: ['HS256'], clockTimestamp: NOW_SECONDS }) as jwt.JwtPayload;
const bearer = (userId = 'u1'): string => `Bearer ${signSessionToken(userId, SECRET, NOW)}`;

beforeEach(() => {
  background.length = 0;
  h = makeHarness();
  setAppForTests(h.app);
});
afterAll(() => setAppForTests(undefined));

/** Every non-2xx JSON body must be exactly { error: { code, message, details? } } with a code from §3.3. */
function expectEnvelope(res: request.Response, status: number, code: string): void {
  expect(res.status).toBe(status);
  expect(Object.keys(res.body)).toEqual(['error']);
  expect(Object.keys(res.body.error).every((k) => ['code', 'message', 'details'].includes(k))).toBe(true);
  expect(res.body.error.code).toBe(code);
  expect(typeof res.body.error.message).toBe('string');
  expect(Object.keys(ERROR_STATUS)).toContain(res.body.error.code);
  expect(ERROR_STATUS[res.body.error.code as keyof typeof ERROR_STATUS]).toBe(status);
}

const seed = async (count: number, userId = 'u1', overrides: (i: number) => Partial<ReturnType<typeof providerMessage>> = () => ({})): Promise<void> => {
  const items = Array.from({ length: count }, (_, i) =>
    providerMessage(`m${String(i).padStart(3, '0')}`, { receivedAt: new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString(), ...overrides(i) }),
  );
  await h.messages.upsertMessages(userId, items);
};

describe('JWT middleware on the three authenticated routes', () => {
  const routes: Array<[string, string, string]> = [
    ['GET', '/api/v1/messages', 'list'],
    ['POST', '/api/v1/messages/send', 'send'],
    ['POST', '/api/v1/messages/m1/read', 'read'],
  ];
  const call = (method: string, path: string, auth?: string) => {
    const r = method === 'GET' ? request(server).get(path) : request(server).post(path).send({});
    return auth ? r.set('Authorization', auth) : r;
  };

  it.each(routes)('%s %s rejects a missing token (%s)', async (method, path) => {
    expectEnvelope(await call(method, path), 401, 'UNAUTHENTICATED');
  });

  it.each(routes)('%s %s rejects malformed, wrongly signed, expired and unsigned tokens (%s)', async (method, path) => {
    const expired = jwt.sign({ sub: 'u1', exp: NOW_SECONDS - 10 }, SECRET, { algorithm: 'HS256' });
    const wrongKey = jwt.sign({ sub: 'u1', exp: NOW_SECONDS + 600 }, 'another-secret', { algorithm: 'HS256' });
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"u1"}').toString('base64url')}.`;
    for (const auth of ['Bearer', 'Bearer not.a.jwt', `Bearer ${wrongKey}`, `Bearer ${expired}`, `Bearer ${unsigned}`, `Basic ${SECRET}`]) {
      expectEnvelope(await call(method, path, auth), 401, 'UNAUTHENTICATED');
    }
  });

  it('rejects a valid token for a user that no longer exists', async () => {
    expectEnvelope(await request(server).get('/api/v1/messages').set('Authorization', bearer('ghost')), 401, 'UNAUTHENTICATED');
  });

  it('does not require a token on the OAuth routes or the webhook', async () => {
    expect((await request(server).get('/api/v1/auth/google/start')).status).toBe(302);
  });
});

describe('method handling and CORS', () => {
  it('answers 405 with Allow in the envelope', async () => {
    const res = await request(server).delete('/api/v1/messages').set('Authorization', bearer());
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
    expectEnvelope(await request(server).get('/api/v1/messages/send').set('Authorization', bearer()), 405, 'METHOD_NOT_ALLOWED');
  });

  it('answers a preflight and sends the CORS headers for the frontend origin', async () => {
    process.env.FRONTEND_URL = `${FRONTEND}/`;
    const pre = await request(server).options('/api/v1/messages');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(pre.headers['access-control-allow-headers']).toContain('Authorization');
    const res = await request(server).get('/api/v1/messages').set('Authorization', bearer());
    expect(res.headers['access-control-allow-origin']).toBe(FRONTEND);
    delete process.env.FRONTEND_URL;
  });
});

describe('GET /api/v1/auth/google/start', () => {
  it('redirects to Google with a signed state that the callback accepts', async () => {
    const res = await request(server).get('/api/v1/auth/google/start');
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.hostname).toBe('accounts.google.com');
    const state = location.searchParams.get('state') as string;
    const payload = verifyAt(state) as { purpose: string; exp: number; iat: number };
    expect(payload.purpose).toBe('oauth_state');
    expect(payload.exp - payload.iat).toBe(600);
  });
});

describe('GET /api/v1/auth/google/callback', () => {
  const state = (): string => signOAuthState(SECRET, NOW);
  const get = (query: Record<string, string>) => request(server).get('/api/v1/auth/google/callback').query(query);

  it('rejects a missing, forged, expired or wrong-purpose state', async () => {
    const expired = jwt.sign({ purpose: 'oauth_state', exp: NOW_SECONDS - 5 }, SECRET);
    const sessionToken = signSessionToken('u1', SECRET, NOW);
    for (const query of [{ code: 'c' } as Record<string, string>, { code: 'c', state: 'x.y.z' }, { code: 'c', state: expired }, { code: 'c', state: sessionToken }, { code: 'c', state: jwt.sign({ purpose: 'oauth_state', exp: NOW_SECONDS + 600 }, 'other') }]) {
      expectEnvelope(await get(query), 400, 'OAUTH_STATE_MISMATCH');
    }
  });

  it('maps access_denied to OAUTH_SCOPE_DENIED and other Google errors to OAUTH_CODE_INVALID', async () => {
    expectEnvelope(await get({ state: state(), error: 'access_denied' }), 403, 'OAUTH_SCOPE_DENIED');
    expectEnvelope(await get({ state: state(), error: 'server_error' }), 400, 'OAUTH_CODE_INVALID');
    expectEnvelope(await get({ state: state() }), 400, 'OAUTH_CODE_INVALID');
  });

  it('maps provider failures to typed errors', async () => {
    const cases: Array<[unknown, number, string]> = [
      [new ProviderError('auth_code_invalid', 'bad'), 400, 'OAUTH_CODE_INVALID'],
      [new ProviderError('scope_denied', 'no'), 403, 'OAUTH_SCOPE_DENIED'],
      [new NoRefreshTokenError(), 400, 'OAUTH_NO_REFRESH_TOKEN'],
      [new ProviderError('upstream', 'boom'), 502, 'GMAIL_UPSTREAM_ERROR'],
      [new Error('database password is hunter2'), 500, 'INTERNAL_ERROR'],
    ];
    for (const [failure, status, code] of cases) {
      h = makeHarness({ completeCallback: async () => { throw failure; } });
      setAppForTests(h.app);
      const res = await get({ code: 'c', state: state() });
      expectEnvelope(res, status, code);
      expect(JSON.stringify(res.body)).not.toContain('hunter2');
    }
  });

  it('on success runs the 50-message initial sync and redirects with the JWT in the fragment', async () => {
    h.mailbox.inbox = Array.from({ length: 80 }, (_, i) => providerMessage(`in${i}`));
    const res = await get({ code: 'good', state: state() });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin).toBe(FRONTEND);
    expect(location.search).toBe(''); // never in the query string
    const token = new URLSearchParams(location.hash.slice(1)).get('token') as string;
    const claims = verifyAt(token) as { sub: string; exp: number; iat: number };
    expect(claims.sub).toBe('u1');
    expect(claims.exp - claims.iat).toBe(7 * 24 * 3600);
    expect(h.messages.rows.size).toBe(50);
    expect(h.users.syncStates.at(-1)).toEqual({ googleId: 'g1', historyId: '500' });
    expect(h.mailbox.flushes).toBeGreaterThan(0);
  });

  it('reports an initial-sync failure as an error, not a redirect', async () => {
    h.mailbox.failWith = new ProviderError('upstream', 'gmail 503');
    const res = await get({ code: 'good', state: state() });
    expectEnvelope(res, 502, 'GMAIL_UPSTREAM_ERROR');
    expect(res.headers.location).toBeUndefined();
  });
});

describe('GET /api/v1/messages', () => {
  const get = (query: Record<string, string> = {}) => request(server).get('/api/v1/messages').query(query).set('Authorization', bearer());

  it('returns { messages, nextCursor } newest first in the contract Message shape', async () => {
    await seed(3);
    const res = await get();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['messages', 'nextCursor']);
    expect(res.body.messages.map((m: { id: string }) => m.id)).toEqual(['m002', 'm001', 'm000']);
    expect(res.body.nextCursor).toBeNull();
    expect(Object.keys(res.body.messages[0]).sort()).toEqual(
      ['bcc', 'cc', 'date', 'from', 'historyId', 'html', 'id', 'inReplyTo', 'internalDate', 'isRead', 'labelIds', 'messageIdHeader', 'sizeEstimate', 'snippet', 'subject', 'text', 'threadId', 'to'].sort(),
    );
    expect(res.body.messages[0]).toMatchObject({ from: { name: 'Ada', email: 'ada@example.com' }, text: 'body m002', isRead: false, labelIds: ['INBOX', 'UNREAD'] });
  });

  it('pages with an opaque cursor: no duplicates, no gaps, ends with null; default limit is 25', async () => {
    await seed(60);
    const first = await get();
    expect(first.body.messages).toHaveLength(25);
    const seen: string[] = first.body.messages.map((m: { id: string }) => m.id);
    let cursor: string | null = first.body.nextCursor;
    while (cursor) {
      const page = await get({ cursor, limit: '25' });
      expect(page.status).toBe(200);
      seen.push(...page.body.messages.map((m: { id: string }) => m.id));
      cursor = page.body.nextCursor;
    }
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('breaks ties on internalDate by id', async () => {
    await seed(4, 'u1', () => ({ receivedAt: '2024-02-02T00:00:00.000Z' }));
    const first = await get({ limit: '2' });
    const second = await get({ limit: '2', cursor: first.body.nextCursor });
    expect([...first.body.messages, ...second.body.messages].map((m: { id: string }) => m.id)).toEqual(['m003', 'm002', 'm001', 'm000']);
  });

  it('filters by label and unread, and rejects a cursor from a different filter', async () => {
    await seed(6, 'u1', (i) => (i % 2 === 0 ? { labels: ['INBOX'], isRead: true } : { labels: ['INBOX', 'UNREAD', 'STARRED'], isRead: false }));
    expect((await get({ unread: 'true' })).body.messages).toHaveLength(3);
    expect((await get({ unread: 'false' })).body.messages).toHaveLength(3);
    expect((await get({ label: 'STARRED' })).body.messages).toHaveLength(3);
    expect((await get({ label: 'TRASH' })).body.messages).toHaveLength(0);
    const page = await get({ limit: '2', unread: 'true' });
    expect(page.body.nextCursor).not.toBeNull();
    expectEnvelope(await get({ limit: '2', unread: 'false', cursor: page.body.nextCursor }), 400, 'CURSOR_INVALID');
    expectEnvelope(await get({ limit: '2', unread: 'true', label: 'INBOX', cursor: page.body.nextCursor }), 400, 'CURSOR_INVALID');
  });

  it('rejects malformed cursors, including injection attempts', async () => {
    for (const cursor of ['garbage', Buffer.from('{"d":"2024-01-01T00:00:00Z","i":"a),or(user_id.neq.x","f":"x"}').toString('base64url'), Buffer.from('[]').toString('base64url')]) {
      expectEnvelope(await get({ cursor }), 400, 'CURSOR_INVALID');
    }
  });

  it('validates limit and unread with details.fields', async () => {
    for (const query of [{ limit: '0' }, { limit: '101' }, { limit: 'abc' }, { limit: '1.5' }, { limit: '-3' }]) {
      const res = await get(query);
      expectEnvelope(res, 400, 'VALIDATION_FAILED');
      expect(res.body.error.details.fields).toHaveProperty('limit');
    }
    const res = await get({ unread: 'yes' });
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
    expect(res.body.error.details.fields).toHaveProperty('unread');
    expect((await get({ limit: '100' })).status).toBe(200);
  });

  it("never returns another user's messages", async () => {
    h.users.rows.set('u2', makeUser({ id: 'u2', googleId: 'g2', email: 'two@example.com' }));
    await seed(2, 'u1');
    await seed(3, 'u2');
    expect((await get()).body.messages).toHaveLength(2);
    const other = await request(server).get('/api/v1/messages').set('Authorization', bearer('u2'));
    expect(other.body.messages).toHaveLength(3);
  });

  describe('on-demand sync (A2)', () => {
    it('does not call Gmail when the stored copy is under 60 seconds old', async () => {
      await get();
      expect(h.mailbox.calls).toEqual([]);
    });

    it('syncs the delta first when the copy is older than 60 seconds', async () => {
      h.now.value = new Date('2024-05-05T00:02:00.000Z');
      await get();
      expect(h.mailbox.calls).toEqual(['listChanges']);
      expect(h.users.syncStates.at(-1)?.historyId).toBe('600');
    });

    it('runs an initial sync for an account that has never synced', async () => {
      h.users.rows.set('u1', makeUser({ historyId: null, lastSyncedAt: null }));
      h.mailbox.inbox = [providerMessage('a'), providerMessage('b')];
      const res = await get();
      expect(res.body.messages).toHaveLength(2);
    });

    it('serves the stored copy when the sync fails', async () => {
      await seed(2);
      h.now.value = new Date('2024-05-05T01:00:00.000Z');
      h.mailbox.failWith = new ProviderError('upstream', '503');
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(2);
    });

    it.each([
      [new ProviderError('token_revoked', 'x'), 401, 'GMAIL_TOKEN_REVOKED'],
      [new ProviderError('rate_limited', 'x', { retryAfterSeconds: 9 }), 429, 'GMAIL_RATE_LIMITED'],
      [new ProviderError('upstream', 'x'), 502, 'GMAIL_UPSTREAM_ERROR'],
    ])('reports %#: the sync error when there is no stored copy', async (failure, status, code) => {
      h.users.rows.set('u1', makeUser({ lastSyncedAt: null }));
      h.mailbox.failWith = failure;
      const res = await get();
      expectEnvelope(res, status, code);
      if (code === 'GMAIL_RATE_LIMITED') expect(res.body.error.details).toEqual({ retryAfterSeconds: 9 });
    });

    it('flags the account when Gmail reports the token revoked', async () => {
      h.now.value = new Date('2024-05-05T01:00:00.000Z');
      h.mailbox.failWith = new ProviderError('token_revoked', 'x');
      await get();
      expect(h.users.rows.get('u1')?.reauthRequired).toBe(true);
    });
  });
});

describe('POST /api/v1/messages/send', () => {
  const post = (body: unknown) => request(server).post('/api/v1/messages/send').set('Authorization', bearer()).send(body as object);
  const valid = { to: ['bob@example.com'], subject: 'Hello', text: 'Hi Bob' };

  it('sends, stores the sent message and answers 201 { message }', async () => {
    const res = await post({ ...valid, threadId: 't1', inReplyTo: '<p@m>', stray: 'ignored' });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body)).toEqual(['message']);
    expect(res.body.message).toMatchObject({ id: 'sent1', subject: 'Hello', labelIds: ['SENT'], isRead: true });
    expect(h.mailbox.sent).toEqual([{ to: ['bob@example.com'], subject: 'Hello', text: 'Hi Bob', threadId: 't1', inReplyTo: '<p@m>' }]);
    expect(h.messages.rows.get('u1:sent1')?.from_address).toBe('ada@example.com');
    expect(h.mailbox.flushes).toBe(1);
  });

  it.each([
    ['empty to', { ...valid, to: [] }, 'to'],
    ['invalid email', { ...valid, to: ['nope'] }, 'to'],
    ['CRLF subject', { ...valid, subject: 'a\r\nBcc: x@y.co' }, 'subject'],
    ['no body', { to: ['a@b.co'], subject: 's' }, 'body'],
    ['inReplyTo without threadId', { ...valid, inReplyTo: '<a@b>' }, 'inReplyTo'],
    ['wrong types', { to: 'a@b.co', subject: 5, text: 'x' }, 'to'],
  ])('rejects %s with VALIDATION_FAILED', async (_name, body, field) => {
    const res = await post(body);
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
    expect(res.body.error.details.fields).toHaveProperty(field);
    expect(h.mailbox.sent).toHaveLength(0);
  });

  it('rejects a non-object or malformed JSON body in the envelope', async () => {
    expectEnvelope(await post([]), 400, 'VALIDATION_FAILED');
    const bad = await request(server).post('/api/v1/messages/send').set('Authorization', bearer()).set('Content-Type', 'application/json').send('{"to": [');
    expectEnvelope(bad, 400, 'VALIDATION_FAILED');
  });

  it.each([
    [new ProviderError('not_found', 'thread'), 404, 'NOT_FOUND'],
    [new ProviderError('rate_limited', 'quota', { retryAfterSeconds: 30 }), 429, 'GMAIL_RATE_LIMITED'],
    [new ProviderError('token_revoked', 'x'), 401, 'GMAIL_TOKEN_REVOKED'],
    [new ProviderError('upstream', 'x'), 502, 'GMAIL_UPSTREAM_ERROR'],
  ])('maps send failure %# to its typed error', async (failure, status, code) => {
    h.mailbox.failWith = failure;
    const res = await post({ ...valid, threadId: 'nope' });
    expectEnvelope(res, status, code);
    expect(h.messages.rows.size).toBe(0);
  });
});

describe('POST /api/v1/messages/:id/read', () => {
  const post = (id: string, userId = 'u1') => request(server).post(`/api/v1/messages/${id}/read`).set('Authorization', bearer(userId));

  it('removes UNREAD in Gmail, updates the stored row and returns { message }', async () => {
    await seed(1);
    const res = await post('m000');
    expect(res.status).toBe(200);
    expect(res.body.message).toMatchObject({ id: 'm000', isRead: true, labelIds: ['INBOX'] });
    expect(h.messages.rows.get('u1:m000')).toMatchObject({ is_read: true, label_ids: ['INBOX'] });
    expect(h.mailbox.calls).toEqual(['setReadState']);
  });

  it('is idempotent for an already-read message', async () => {
    await seed(1, 'u1', () => ({ labels: ['INBOX'], isRead: true }));
    expect((await post('m000')).status).toBe(200);
    expect((await post('m000')).body.message.isRead).toBe(true);
  });

  it('returns NOT_FOUND for an unknown id without calling Gmail', async () => {
    expectEnvelope(await post('missing'), 404, 'NOT_FOUND');
    expect(h.mailbox.calls).toEqual([]);
  });

  it("returns NOT_FOUND for another user's message and leaves it untouched", async () => {
    h.users.rows.set('u2', makeUser({ id: 'u2', googleId: 'g2' }));
    await seed(1, 'u2');
    expectEnvelope(await post('m000', 'u1'), 404, 'NOT_FOUND');
    expect(h.messages.rows.get('u2:m000')?.is_read).toBe(false);
  });

  it.each([
    [new ProviderError('not_found', 'x'), 404, 'NOT_FOUND'],
    [new ProviderError('token_revoked', 'x'), 401, 'GMAIL_TOKEN_REVOKED'],
    [new ProviderError('rate_limited', 'x'), 429, 'GMAIL_RATE_LIMITED'],
    [new ProviderError('upstream', 'x'), 502, 'GMAIL_UPSTREAM_ERROR'],
  ])('maps Gmail failure %# and leaves the stored row unchanged', async (failure, status, code) => {
    await seed(1);
    h.mailbox.failWith = failure;
    expectEnvelope(await post('m000'), status, code);
    expect(h.messages.rows.get('u1:m000')?.is_read).toBe(false);
  });
});

describe('POST /webhook/gmail', () => {
  const body = { message: { data: Buffer.from(JSON.stringify({ emailAddress: 'me@example.com', historyId: '700' })).toString('base64') } };

  it('rejects a missing or wrong verification token with the envelope', async () => {
    expectEnvelope(await request(server).post('/webhook/gmail').send(body), 401, 'WEBHOOK_UNAUTHENTICATED');
    expectEnvelope(await request(server).post('/webhook/gmail?token=nope').send(body), 401, 'WEBHOOK_UNAUTHENTICATED');
    expect(background).toHaveLength(0);
  });

  it('answers 200 with an empty body and hands the delta sync to waitUntil', async () => {
    const res = await request(server).post('/webhook/gmail?token=hook-token').send(body);
    expect(res.status).toBe(200);
    expect(res.text).toBe('');
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(h.mailbox.calls).toEqual(['listChanges']);
    expect(h.users.syncStates.at(-1)?.historyId).toBe('700');
  });

  it('acknowledges malformed pushes with 200', async () => {
    const res = await request(server).post('/webhook/gmail?token=hook-token').send({ nope: true });
    expect(res.status).toBe(200);
    await Promise.all(background);
    expect(h.mailbox.calls).toEqual([]);
  });

  it('is rewritten from /webhook/gmail by vercel.json and lives outside /api/v1', () => {
    const config = JSON.parse(readFileSync(join(__dirname, '../../vercel.json'), 'utf8')) as { rewrites: Array<{ source: string; destination: string }> };
    expect(config.rewrites).toContainEqual({ source: '/webhook/gmail', destination: '/api/webhook/gmail' });
  });
});

describe('unhandled failures', () => {
  it('missing configuration is CONFIG_ERROR, without naming the missing settings', async () => {
    setAppForTests(undefined);
    const saved = { ...process.env };
    for (const name of ['JWT_SECRET', 'GOOGLE_CLIENT_ID']) delete process.env[name];
    const res = await request(server).get('/api/v1/auth/google/start');
    process.env = saved;
    expectEnvelope(res, 500, 'CONFIG_ERROR');
    expect(JSON.stringify(res.body)).not.toMatch(/JWT_SECRET|GOOGLE_CLIENT_ID/);
  });
});

describe('configuration errors', () => {
  it('loadConfig throws a ConfigError naming the missing variables, and the API reports CONFIG_ERROR without them', () => {
    const { loadConfig, ConfigError } = jest.requireActual('../../src/config') as typeof import('../../src/config');
    const { toApiError } = jest.requireActual('../../src/http/envelope') as typeof import('../../src/http/envelope');
    let caught: unknown;
    try {
      loadConfig({});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain('JWT_SECRET');
    const api = toApiError(caught, () => undefined);
    expect(api.status).toBe(500);
    expect(api.code).toBe('CONFIG_ERROR');
    expect(api.message).not.toContain('JWT_SECRET');
  });
});
