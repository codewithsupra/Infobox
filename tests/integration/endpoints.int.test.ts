// Every endpoint of CONTRACT.md §4 over HTTP (supertest against the real api/ functions), with the real Supabase
// stores and crypto. Google is faked: the OAuth client and the Gmail API are in-process stand-ins.
// The last test checks that every error code in §4's tables was triggered by a test in this file.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setAppForTests } from '../../src/app';
import { ConfigError } from '../../src/config';
import type { GmailApi } from '../../src/providers/gmail/auth';
import { ERROR_STATUS, type ErrorCode } from '../../src/http/envelope';
import { ProviderError } from '../../src/providers/errors';
import { createGmailMailbox } from '../../src/providers/gmail/session';
import { signOAuthState, signSessionToken } from '../../src/middleware/auth';
import { makeMailbox, providerMessage } from '../helpers/fakes';
import { createTestServer } from '../helpers/server';
import {
  bearerFor,
  cleanupTestData,
  insertUser,
  JWT_SECRET_FOR_TESTS,
  makeLiveApp,
  newIdentity,
  supabase,
  type LiveHarness,
} from './helpers/live';
import type { UserRecord } from '../../src/db/users';

const background: Array<Promise<unknown>> = [];
jest.mock('@vercel/functions', () => ({
  waitUntil: (promise: Promise<unknown>) => {
    background.push(promise);
  },
}));

const server = createTestServer();
const FRONTEND = 'https://app.example.test';
const CRON = 'Bearer integration-cron-secret';
const CONTRACT = join(__dirname, '..', '..', 'CONTRACT.md');

/** "section:CODE:status" for every error response a test has asserted. */
const observed = new Set<string>();
/** Every HTTP status a test has asserted. */
const statuses = new Set<number>();

afterAll(async () => {
  setAppForTests(undefined);
  await cleanupTestData();
});

beforeEach(() => {
  background.length = 0;
});

// ---------------------------------------------------------------- helpers

type ErrorBody = { error: { code: string; message: string; details?: Record<string, unknown> } };

/** Asserts the response is exactly { error: { code, message, details? } } with this status and code, and records it. */
function expectError(section: string, res: request.Response, status: number, code: ErrorCode): void {
  statuses.add(status);
  expect({ status: res.status, code: (res.body as Partial<ErrorBody>).error?.code }).toEqual({ status, code });
  const body = res.body as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(['error']);
  const err = body.error as Record<string, unknown>;
  expect(Object.keys(err).filter((k) => k !== 'details').sort()).toEqual(['code', 'message']);
  expect(typeof err.message).toBe('string');
  expect(ERROR_STATUS[code]).toBe(status);
  observed.add(`${section}:${code}:${status}`);
}

function expectOk(res: request.Response, status: number): void {
  statuses.add(status);
  expect(res.status).toBe(status);
}

function fieldsOf(res: request.Response): Record<string, unknown> {
  return ((res.body as ErrorBody).error.details ?? {}).fields as Record<string, unknown>;
}

/** Runs `work` with console.error silenced (unhandled errors are logged by design). */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}

const seconds = (ms: number): string => new Date(Date.now() + ms).toISOString();
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

async function setup(options: Parameters<typeof insertUser>[0] = {}): Promise<{ user: UserRecord; h: LiveHarness }> {
  const user = await insertUser(options);
  const h = makeLiveApp({ googleId: user.googleId, email: user.email ?? '' });
  setAppForTests(h.app);
  return { user, h };
}

interface Seed {
  id: string;
  labels?: string[];
  receivedAt?: string;
  subject?: string;
}

/** Writes messages through the live messages store, with the read and starred flags derived from the labels. */
async function seed(h: LiveHarness, userId: string, rows: Seed[]): Promise<void> {
  const items = rows.map((r) => {
    const labels = r.labels ?? ['INBOX', 'UNREAD'];
    return providerMessage(r.id, {
      labels,
      isRead: !labels.includes('UNREAD'),
      isStarred: labels.includes('STARRED'),
      receivedAt: r.receivedAt ?? '2024-01-01T00:00:00.000Z',
      subject: r.subject ?? `subject ${r.id}`,
    });
  });
  await h.app.messages.upsertMessages(userId, items);
}

async function storedRow(userId: string, gmailId: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase().from('messages').select('*').eq('user_id', userId).eq('gmail_id', gmailId).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Record<string, unknown> | null) ?? null;
}

async function userRow(googleId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabase().from('users').select('*').eq('google_id', googleId).single();
  if (error) throw new Error(error.message);
  return data as Record<string, unknown>;
}

async function messageCount(userId: string): Promise<number> {
  const { count, error } = await supabase().from('messages').select('id', { count: 'exact', head: true }).eq('user_id', userId);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** Errors shaped like the googleapis (gaxios) errors that mapGoogleError reads. */
function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`Request failed with status ${status}`), { response: { status, data: {}, headers } });
}
function revokedError(): Error {
  return Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
}

/** A stateful stand-in for the Gmail API: labels per message, sends recorded, failures injectable. */
interface GmailStub {
  api: GmailApi;
  labels: Map<string, string[]>;
  sends: Array<{ raw: string; threadId?: string }>;
  sentId: string;
  fail: { send?: unknown; readBack?: unknown; modify?: unknown; batchModify?: unknown; minimal?: unknown };
}

function applyLabels(labels: string[], change: { addLabelIds?: string[]; removeLabelIds?: string[] }): string[] {
  const kept = labels.filter((l) => !(change.removeLabelIds ?? []).includes(l));
  return [...new Set([...kept, ...(change.addLabelIds ?? [])])];
}

function makeGmailStub(): GmailStub {
  const stub: GmailStub = { api: undefined as unknown as GmailApi, labels: new Map(), sends: [], sentId: 'sent-1', fail: {} };
  const sentResources = new Map<string, Record<string, unknown>>();
  const users = {
    messages: {
      send: async (params: { requestBody: { raw: string; threadId?: string } }) => {
        stub.sends.push(params.requestBody);
        if (stub.fail.send) throw stub.fail.send;
        const raw = Buffer.from(params.requestBody.raw, 'base64url').toString('utf8');
        const header = (name: string): string | undefined => new RegExp(`^${name}: (.*)$`, 'm').exec(raw)?.[1]?.trim();
        const headers = [
          { name: 'To', value: header('To') },
          { name: 'Subject', value: header('Subject') },
          { name: 'In-Reply-To', value: header('In-Reply-To') },
        ].filter((h): h is { name: string; value: string } => typeof h.value === 'string');
        const threadId = params.requestBody.threadId ?? 'thread-new';
        sentResources.set(stub.sentId, {
          id: stub.sentId,
          threadId,
          historyId: '7000',
          internalDate: '1704067200000',
          labelIds: ['SENT'],
          snippet: 'sent snippet',
          sizeEstimate: raw.length,
          payload: { mimeType: 'text/plain', headers },
        });
        return { data: { id: stub.sentId, threadId, labelIds: ['SENT'] } };
      },
      get: async (params: { id: string; format: string }) => {
        if (params.format === 'minimal') {
          if (stub.fail.minimal) throw stub.fail.minimal;
          const labels = stub.labels.get(params.id);
          if (!labels) throw httpError(404);
          return { data: { id: params.id, labelIds: labels } };
        }
        if (stub.fail.readBack) throw stub.fail.readBack;
        const sent = sentResources.get(params.id);
        if (!sent) throw httpError(404);
        return { data: sent };
      },
      modify: async (params: { id: string; requestBody: { addLabelIds?: string[]; removeLabelIds?: string[] } }) => {
        if (stub.fail.modify) throw stub.fail.modify;
        const labels = stub.labels.get(params.id);
        if (!labels) throw httpError(404);
        const next = applyLabels(labels, params.requestBody);
        stub.labels.set(params.id, next);
        return { data: { id: params.id, labelIds: next } };
      },
      batchModify: async (params: { requestBody: { ids: string[]; addLabelIds?: string[]; removeLabelIds?: string[] } }) => {
        if (stub.fail.batchModify) throw stub.fail.batchModify;
        for (const id of params.requestBody.ids) {
          const labels = stub.labels.get(id);
          if (!labels) throw httpError(404);
          stub.labels.set(id, applyLabels(labels, params.requestBody));
        }
        return { data: {} };
      },
    },
  };
  stub.api = { users } as unknown as GmailApi;
  return stub;
}

/** Routes the live app's mailbox through the Gmail stub, so the real Gmail layer (and its error mapping) runs. */
function useGmail(h: LiveHarness, stub: GmailStub): void {
  h.app.openMailbox = () => ({ ...createGmailMailbox(stub.api), flushTokenWrites: async () => undefined });
}

async function seedWithStub(h: LiveHarness, stub: GmailStub, userId: string, id: string, labels = ['INBOX', 'UNREAD']): Promise<void> {
  await seed(h, userId, [{ id, labels }]);
  stub.labels.set(id, labels);
}

/** Pub/Sub push body for a notification. */
const pushBody = (emailAddress: string, historyId: string): object => ({
  message: { data: Buffer.from(JSON.stringify({ emailAddress, historyId }), 'utf8').toString('base64url'), messageId: '1', publishTime: 'now' },
  subscription: 'projects/x/subscriptions/gmail-push',
});

const expiredBearer = (userId: string): string => `Bearer ${signSessionToken(userId, JWT_SECRET_FOR_TESTS(), new Date(Date.now() - 8 * 86400_000))}`;
const wrongSecretBearer = (userId: string): string => `Bearer ${signSessionToken(userId, 'another-secret-that-is-long-enough', new Date())}`;
const validState = (): string => signOAuthState(JWT_SECRET_FOR_TESTS(), new Date());

// ---------------------------------------------------------------- 4.1 OAuth start

describe('4.1 GET /api/v1/auth/google/start', () => {
  it('302s to Google with access_type=offline, prompt=consent, the Gmail and identity scopes, and a 10-minute state JWT', async () => {
    const { h } = await setup();
    const res = await request(server).get('/api/v1/auth/google/start');
    expectOk(res, 302);
    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://accounts.example.test/auth');
    expect(location.searchParams.get('access_type')).toBe('offline');
    expect(location.searchParams.get('prompt')).toBe('consent');
    expect(location.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.modify openid email');
    const payload = jwt.verify(location.searchParams.get('state') as string, h.app.config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(payload.purpose).toBe('oauth_state');
    expect((payload.exp as number) - (payload.iat as number)).toBe(600);
  });

  it('POST is 405 with Allow: GET', async () => {
    await setup();
    const res = await request(server).post('/api/v1/auth/google/start');
    expectError('4.1', res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const { h } = await setup();
    h.app.oauth.authorizationUrl = () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).get('/api/v1/auth/google/start'));
    expectError('4.1', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });
});

describe('4.1 GET /api/v1/auth/google (alias of /start)', () => {
  it('302s to Google with a 10-minute signed state, exactly like /start', async () => {
    const { h } = await setup();
    const res = await request(server).get('/api/v1/auth/google');
    expectOk(res, 302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('access_type')).toBe('offline');
    const payload = jwt.verify(location.searchParams.get('state') as string, h.app.config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(payload.purpose).toBe('oauth_state');
  });

  it.each(['post', 'put', 'delete', 'patch'] as const)('%s is 405 METHOD_NOT_ALLOWED with Allow: GET', async (method) => {
    await setup();
    const res = await request(server)[method]('/api/v1/auth/google');
    expectError('4.1', res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
  });

  it('a configuration failure is CONFIG_ERROR (500) and names no setting', async () => {
    const { h } = await setup();
    h.app.oauth.authorizationUrl = () => {
      throw new ConfigError('missing environment variables: GOOGLE_CLIENT_ID');
    };
    for (const path of ['/api/v1/auth/google', '/api/v1/auth/google/start']) {
      const res = await quietly(() => request(server).get(path));
      expectError('4.1', res, 500, 'CONFIG_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('GOOGLE_CLIENT_ID');
    }
  });
});

// ---------------------------------------------------------------- 4.2 OAuth callback

describe('4.2 GET /api/v1/auth/google/callback', () => {
  const callback = (query: Record<string, string>) => request(server).get('/api/v1/auth/google/callback').query(query);

  it('302s to FRONTEND_URL/#token=<jwt> with the token in the fragment, runs a 50-message sync and registers the watch', async () => {
    const identity = newIdentity();
    const h = makeLiveApp(identity);
    setAppForTests(h.app);
    h.mailbox.inbox = Array.from({ length: 60 }, (_, i) => providerMessage(`init-${String(i).padStart(2, '0')}`, { receivedAt: new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString() }));

    const res = await callback({ code: 'good-code', state: validState() });
    expectOk(res, 302);
    const location = res.headers.location as string;
    expect(location.startsWith(`${FRONTEND}/#token=`)).toBe(true);
    expect(location).not.toContain('?');
    expect(res.headers['set-cookie']).toBeUndefined();

    const token = location.slice(`${FRONTEND}/#token=`.length);
    const payload = jwt.verify(token, JWT_SECRET_FOR_TESTS(), { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect((payload.exp as number) - (payload.iat as number)).toBe(7 * 24 * 3600);

    const row = await userRow(identity.googleId);
    expect(payload.sub).toBe(row.id);
    expect(await messageCount(row.id as string)).toBe(50);
    expect(h.watchCalls).toHaveLength(1);
    expect(Date.parse(row.watch_expiry as string)).toBeGreaterThan(Date.now() + 6 * 86400_000);
    // The watch stores 777; the initial sync then stores the mailbox's own sync cursor (makeMailbox: 500).
    expect(row.history_id).toBe('500');
  });

  it('a missing, expired, garbage or session-token state is OAUTH_STATE_MISMATCH (400)', async () => {
    const { h } = await setup();
    const expired = signOAuthState(JWT_SECRET_FOR_TESTS(), new Date(Date.now() - 11 * 60_000));
    const sessionToken = signSessionToken(randomUUID(), JWT_SECRET_FOR_TESTS());
    const cases: Array<Record<string, string>> = [
      { code: 'good-code' },
      { code: 'good-code', state: expired },
      { code: 'good-code', state: 'not-a-jwt' },
      { code: 'good-code', state: sessionToken },
    ];
    for (const query of cases) {
      const res = await callback(query);
      expectError('4.2', res, 400, 'OAUTH_STATE_MISMATCH');
    }
    expect(h.clients).toHaveLength(0);
  });

  it('a rejected code (invalid_grant) and a Google error other than access_denied are OAUTH_CODE_INVALID (400)', async () => {
    const h = makeLiveApp();
    setAppForTests(h.app);
    expectError('4.2', await callback({ code: 'bad-code', state: validState() }), 400, 'OAUTH_CODE_INVALID');
    expectError('4.2', await callback({ error: 'server_error', state: validState() }), 400, 'OAUTH_CODE_INVALID');
    expectError('4.2', await callback({ state: validState() }), 400, 'OAUTH_CODE_INVALID');
  });

  it('error=access_denied, or a granted scope list without gmail.modify, is OAUTH_SCOPE_DENIED (403)', async () => {
    const h = makeLiveApp();
    setAppForTests(h.app);
    expectError('4.2', await callback({ error: 'access_denied', state: validState() }), 403, 'OAUTH_SCOPE_DENIED');

    h.oauth.scope = 'openid email';
    const res = await callback({ code: 'good-code', state: validState() });
    expectError('4.2', res, 403, 'OAUTH_SCOPE_DENIED');
    const { data } = await supabase().from('users').select('id').eq('google_id', h.oauth.googleId);
    expect(data).toHaveLength(0);
  });

  it('a token response with no refresh token for a new account is OAUTH_NO_REFRESH_TOKEN (400)', async () => {
    const h = makeLiveApp();
    setAppForTests(h.app);
    h.oauth.issueRefreshToken = false;
    expectError('4.2', await callback({ code: 'good-code', state: validState() }), 400, 'OAUTH_NO_REFRESH_TOKEN');
  });

  it('a 5xx from Google on the token exchange, or on the initial sync, is GMAIL_UPSTREAM_ERROR (502)', async () => {
    const h = makeLiveApp();
    setAppForTests(h.app);
    expectError('4.2', await quietly(() => callback({ code: 'upstream-down', state: validState() })), 502, 'GMAIL_UPSTREAM_ERROR');

    const h2 = makeLiveApp();
    setAppForTests(h2.app);
    h2.mailbox.failWith = new ProviderError('upstream', 'Google 503');
    expectError('4.2', await quietly(() => callback({ code: 'good-code', state: validState() })), 502, 'GMAIL_UPSTREAM_ERROR');
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const h = makeLiveApp();
    setAppForTests(h.app);
    h.app.oauth.completeCallback = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => callback({ code: 'good-code', state: validState() }));
    expectError('4.2', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });

  it('POST is 405 with Allow: GET', async () => {
    expectError('4.2', await request(server).post('/api/v1/auth/google/callback'), 405, 'METHOD_NOT_ALLOWED');
  });
});

// ---------------------------------------------------------------- 4.3 message list

const LIST = '/api/v1/messages';

describe('4.3 GET /api/v1/messages', () => {
  const thirty = (): Seed[] => Array.from({ length: 30 }, (_, i) => ({ id: `m-${String(i).padStart(2, '0')}`, receivedAt: new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString() }));

  it('returns the default 25 newest first, with the full Message shape and a nextCursor', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, thirty());
    const res = await request(server).get(LIST).set('Authorization', bearerFor(user.id));
    expectOk(res, 200);
    const body = res.body as { messages: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(body.messages).toHaveLength(25);
    expect(body.messages[0].id).toBe('m-29');
    expect(body.nextCursor).not.toBeNull();
    expect(Object.keys(body.messages[0]).sort()).toEqual(
      ['bcc', 'cc', 'date', 'historyId', 'html', 'id', 'internalDate', 'inReplyTo', 'isRead', 'labelIds', 'messageIdHeader', 'sizeEstimate', 'snippet', 'subject', 'text', 'threadId', 'to', 'from'].sort(),
    );
  });

  it('honours limit from 1 to 100 and returns a null nextCursor when the last page is reached', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, thirty());
    const one = await request(server).get(LIST).query({ limit: 1 }).set('Authorization', bearerFor(user.id));
    expect((one.body as { messages: unknown[] }).messages).toHaveLength(1);
    const all = await request(server).get(LIST).query({ limit: 100 }).set('Authorization', bearerFor(user.id));
    expect((all.body as { messages: unknown[]; nextCursor: unknown }).messages).toHaveLength(30);
    expect((all.body as { nextCursor: unknown }).nextCursor).toBeNull();
  });

  it('cursor paging with a small page size returns every message once, in order, with no gaps', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, thirty());
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const res = await request(server)
        .get(LIST)
        .query({ limit: 7, ...(cursor ? { cursor } : {}) })
        .set('Authorization', bearerFor(user.id));
      const body = res.body as { messages: Array<{ id: string }>; nextCursor: string | null };
      seen.push(...body.messages.map((m) => m.id));
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('ties on internalDate are broken by id, descending', async () => {
    const { user, h } = await setup();
    const at = '2024-02-02T02:02:02.000Z';
    await seed(h, user.id, [
      { id: 'tie-a', receivedAt: at },
      { id: 'tie-c', receivedAt: at },
      { id: 'tie-b', receivedAt: at },
    ]);
    const res = await request(server).get(LIST).set('Authorization', bearerFor(user.id));
    expect((res.body as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual(['tie-c', 'tie-b', 'tie-a']);
  });

  it('the label filter returns only messages carrying that label', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, [
      { id: 'in-1', labels: ['INBOX'] },
      { id: 'work-1', labels: ['Work'] },
      { id: 'in-2', labels: ['INBOX', 'UNREAD'] },
    ]);
    const res = await request(server).get(LIST).query({ label: 'INBOX' }).set('Authorization', bearerFor(user.id));
    expect((res.body as { messages: Array<{ id: string }> }).messages.map((m) => m.id).sort()).toEqual(['in-1', 'in-2']);
  });

  it('the unread filter returns only unread (true) or only read (false) messages', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, [
      { id: 'u-1', labels: ['INBOX', 'UNREAD'] },
      { id: 'r-1', labels: ['INBOX'] },
      { id: 'u-2', labels: ['UNREAD'] },
    ]);
    const unread = await request(server).get(LIST).query({ unread: 'true' }).set('Authorization', bearerFor(user.id));
    expect((unread.body as { messages: Array<{ id: string; isRead: boolean }> }).messages.map((m) => m.id).sort()).toEqual(['u-1', 'u-2']);
    const read = await request(server).get(LIST).query({ unread: 'false' }).set('Authorization', bearerFor(user.id));
    expect((read.body as { messages: Array<{ id: string; isRead: boolean }> }).messages.map((m) => m.id)).toEqual(['r-1']);
  });

  it('syncs on demand when the stored copy is older than 60 seconds, and not when it is fresh', async () => {
    const fresh = await setup({ lastSyncedAt: ago(10_000) });
    await request(server).get(LIST).set('Authorization', bearerFor(fresh.user.id));
    expect(fresh.h.mailbox.calls).not.toContain('listChanges');

    const stale = await setup({ lastSyncedAt: ago(120_000) });
    const res = await request(server).get(LIST).set('Authorization', bearerFor(stale.user.id));
    expectOk(res, 200);
    expect(stale.h.mailbox.calls).toContain('listChanges');
    const row = await userRow(stale.user.googleId);
    expect(Date.now() - Date.parse(row.last_synced_at as string)).toBeLessThan(60_000);
  });

  it('serves the stale stored copy with 200 when the on-demand sync fails', async () => {
    const { user, h } = await setup({ lastSyncedAt: ago(120_000) });
    await seed(h, user.id, [{ id: 'kept-1' }]);
    h.mailbox.failWith = new ProviderError('upstream', 'Google is down');
    const res = await request(server).get(LIST).set('Authorization', bearerFor(user.id));
    expectOk(res, 200);
    expect((res.body as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual(['kept-1']);
  });

  it('never returns another user’s rows', async () => {
    const alice = await setup();
    const bob = await insertUser();
    await seed(alice.h, alice.user.id, [{ id: 'alice-1' }]);
    await seed(alice.h, bob.id, [{ id: 'bob-1' }]);
    const res = await request(server).get(LIST).set('Authorization', bearerFor(alice.user.id));
    expect((res.body as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual(['alice-1']);
  });

  it('a cursor from a different filter set, or undecodable, is CURSOR_INVALID (400)', async () => {
    const { user, h } = await setup();
    await seed(h, user.id, thirty().map((m, i) => ({ ...m, labels: i % 2 === 0 ? ['INBOX', 'UNREAD'] : ['INBOX'] })));
    const unread = await request(server).get(LIST).query({ unread: 'true', limit: 5 }).set('Authorization', bearerFor(user.id));
    const cursor = (unread.body as { nextCursor: string }).nextCursor;
    expect(cursor).toBeTruthy();
    expectError('4.3', await request(server).get(LIST).query({ cursor }).set('Authorization', bearerFor(user.id)), 400, 'CURSOR_INVALID');
    expectError('4.3', await request(server).get(LIST).query({ cursor: 'zzz not a cursor' }).set('Authorization', bearerFor(user.id)), 400, 'CURSOR_INVALID');
    const emptyJson = Buffer.from('{}', 'utf8').toString('base64url');
    expectError('4.3', await request(server).get(LIST).query({ cursor: emptyJson }).set('Authorization', bearerFor(user.id)), 400, 'CURSOR_INVALID');
  });

  it('out-of-range or non-boolean query values are VALIDATION_FAILED (400) with details.fields', async () => {
    const { user } = await setup();
    const cases: Array<[Record<string, string>, string]> = [
      [{ limit: '0' }, 'limit'],
      [{ limit: '101' }, 'limit'],
      [{ limit: 'abc' }, 'limit'],
      [{ limit: '1.5' }, 'limit'],
      [{ unread: 'yes' }, 'unread'],
    ];
    for (const [query, field] of cases) {
      const res = await request(server).get(LIST).query(query).set('Authorization', bearerFor(user.id));
      expectError('4.3', res, 400, 'VALIDATION_FAILED');
      expect(fieldsOf(res)).toHaveProperty(field);
    }
  });

  it('a missing, malformed, expired, wrong-secret or unknown-user token is UNAUTHENTICATED (401)', async () => {
    const { user } = await setup();
    const unknownUser = `Bearer ${signSessionToken(randomUUID(), JWT_SECRET_FOR_TESTS())}`;
    const variants = [undefined, 'Basic abc', 'Bearer garbage.token.value', expiredBearer(user.id), wrongSecretBearer(user.id), unknownUser];
    for (const auth of variants) {
      const req = request(server).get(LIST);
      const res = await (auth === undefined ? req : req.set('Authorization', auth));
      expectError('4.3', res, 401, 'UNAUTHENTICATED');
    }
  });

  it('a stored copy that cannot be refreshed, with no stored copy at all, is GMAIL_TOKEN_REVOKED (401) and the account is flagged', async () => {
    const { user, h } = await setup({ lastSyncedAt: null });
    h.mailbox.failWith = new ProviderError('token_revoked', 'revoked');
    expectError('4.3', await request(server).get(LIST).set('Authorization', bearerFor(user.id)), 401, 'GMAIL_TOKEN_REVOKED');
    expect((await userRow(user.googleId)).reauth_required).toBe(true);
  });

  it('a rate-limited on-demand sync with no stored copy is GMAIL_RATE_LIMITED (429) with retryAfterSeconds', async () => {
    const { user, h } = await setup({ lastSyncedAt: null });
    h.mailbox.failWith = new ProviderError('rate_limited', 'slow down', { retryAfterSeconds: 30 });
    const res = await request(server).get(LIST).set('Authorization', bearerFor(user.id));
    expectError('4.3', res, 429, 'GMAIL_RATE_LIMITED');
    expect((res.body as ErrorBody).error.details).toEqual({ retryAfterSeconds: 30 });
  });

  it('an upstream failure with no stored copy is GMAIL_UPSTREAM_ERROR (502)', async () => {
    const { user, h } = await setup({ lastSyncedAt: null });
    h.mailbox.failWith = new ProviderError('upstream', 'Google 500');
    expectError('4.3', await quietly(() => request(server).get(LIST).set('Authorization', bearerFor(user.id))), 502, 'GMAIL_UPSTREAM_ERROR');
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const { user, h } = await setup();
    h.app.messages.listMessages = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).get(LIST).set('Authorization', bearerFor(user.id)));
    expectError('4.3', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });
});

// ---------------------------------------------------------------- 4.4 send

const SEND = '/api/v1/messages/send';

describe('4.4 POST /api/v1/messages/send', () => {
  it('201s with the sent message, stores it, and passes threadId and inReplyTo through to Gmail', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    const res = await request(server)
      .post(SEND)
      .set('Authorization', bearerFor(user.id))
      .send({ to: ['bob@example.com'], subject: 'Re: plans', text: 'Sounds good', threadId: 'thread-7', inReplyTo: '<parent@mail.example.com>' });
    expectOk(res, 201);
    const message = (res.body as { message: Record<string, unknown> }).message;
    expect(message).toMatchObject({ id: 'sent-1', threadId: 'thread-7', inReplyTo: '<parent@mail.example.com>', subject: 'Re: plans' });

    expect(stub.sends).toHaveLength(1);
    expect(stub.sends[0].threadId).toBe('thread-7');
    const raw = Buffer.from(stub.sends[0].raw, 'base64url').toString('utf8');
    expect(raw).toContain('In-Reply-To: <parent@mail.example.com>');
    expect(raw).toContain('References: <parent@mail.example.com>');

    const row = await storedRow(user.id, 'sent-1');
    expect(row).toMatchObject({ thread_id: 'thread-7', is_read: true });
  });

  it('a send without threadId is accepted and creates a new thread', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    const res = await request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'New', html: '<p>hi</p>' });
    expectOk(res, 201);
    expect(stub.sends[0].threadId).toBeUndefined();
  });

  it.each([
    ['an empty to', { to: [] }, 'to'],
    ['more than 50 recipients', { to: Array.from({ length: 51 }, (_, i) => `r${i}@example.com`) }, 'to'],
    ['an invalid email', { to: ['not-an-email'] }, 'to'],
    ['CRLF in the subject (header injection)', { subject: 'Hi\r\nBcc: victim@example.com' }, 'subject'],
    ['a subject over 998 characters', { subject: 'a'.repeat(999) }, 'subject'],
    ['an empty subject', { subject: '' }, 'subject'],
    ['neither text nor html', { text: undefined, html: undefined }, 'body'],
    ['inReplyTo without threadId', { threadId: undefined, inReplyTo: '<p@mail>' }, 'inReplyTo'],
  ])('%s is VALIDATION_FAILED (400) naming the field, and Gmail is not called', async (_label, change, field) => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    const body: Record<string, unknown> = { to: ['bob@example.com'], subject: 'Hello', text: 'body', ...change };
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    const res = await request(server).post(SEND).set('Authorization', bearerFor(user.id)).send(body);
    expectError('4.4', res, 400, 'VALIDATION_FAILED');
    expect(fieldsOf(res)).toHaveProperty(field);
    expect(stub.sends).toHaveLength(0);
  });

  it('a body that is not a JSON object, or malformed JSON, is VALIDATION_FAILED (400)', async () => {
    const { user, h } = await setup();
    useGmail(h, makeGmailStub());
    expectError('4.4', await request(server).post(SEND).set('Authorization', bearerFor(user.id)).send(['not', 'an', 'object']), 400, 'VALIDATION_FAILED');
    const malformed = await request(server).post(SEND).set('Authorization', bearerFor(user.id)).set('Content-Type', 'application/json').send('{"to": [');
    expectError('4.4', malformed, 400, 'VALIDATION_FAILED');
  });

  it('a threadId Gmail does not know (404) is NOT_FOUND (404)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.send = httpError(404);
    useGmail(h, stub);
    const res = await request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y', threadId: 'gone' });
    expectError('4.4', res, 404, 'NOT_FOUND');
  });

  it('a malformed threadId Gmail answers with 400 is also NOT_FOUND (404)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.send = httpError(400);
    useGmail(h, stub);
    const res = await request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y', threadId: '!!bad' });
    expectError('4.4', res, 404, 'NOT_FOUND');
  });

  it('a revoked token is GMAIL_TOKEN_REVOKED (401) and the account is flagged', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.send = revokedError();
    useGmail(h, stub);
    const res = await quietly(() => request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y' }));
    expectError('4.4', res, 401, 'GMAIL_TOKEN_REVOKED');
    expect((await userRow(user.googleId)).reauth_required).toBe(true);
  });

  it('the Gmail sending quota is GMAIL_RATE_LIMITED (429) with retryAfterSeconds', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.send = httpError(429, { 'retry-after': '120' });
    useGmail(h, stub);
    const res = await quietly(() => request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y' }));
    expectError('4.4', res, 429, 'GMAIL_RATE_LIMITED');
    expect((res.body as ErrorBody).error.details).toEqual({ retryAfterSeconds: 120 });
  });

  it('a Gmail 5xx on send is GMAIL_UPSTREAM_ERROR (502), is not retried, and stores nothing', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.send = httpError(503);
    useGmail(h, stub);
    const res = await quietly(() => request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y' }));
    expectError('4.4', res, 502, 'GMAIL_UPSTREAM_ERROR');
    expect(stub.sends).toHaveLength(1);
    expect(await messageCount(user.id)).toBe(0);
  });

  it('when Gmail accepted the message but the read-back fails, it is GMAIL_UPSTREAM_ERROR (502) saying it was sent, and nothing is stored', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.readBack = httpError(500);
    useGmail(h, stub);
    const res = await quietly(() => request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y' }));
    expectError('4.4', res, 502, 'GMAIL_UPSTREAM_ERROR');
    expect((res.body as ErrorBody).error.message).toMatch(/already|was sent|do not retry/i);
    expect(await messageCount(user.id)).toBe(0);
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const { user, h } = await setup();
    useGmail(h, makeGmailStub());
    h.app.messages.upsertMessages = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).post(SEND).set('Authorization', bearerFor(user.id)).send({ to: ['bob@example.com'], subject: 'x', text: 'y' }));
    expectError('4.4', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });

  it('a missing, expired or garbage token is UNAUTHENTICATED (401) and Gmail is not called', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    const body = { to: ['bob@example.com'], subject: 'x', text: 'y' };
    expectError('4.4', await request(server).post(SEND).send(body), 401, 'UNAUTHENTICATED');
    expectError('4.4', await request(server).post(SEND).set('Authorization', 'Bearer nonsense').send(body), 401, 'UNAUTHENTICATED');
    expectError('4.4', await request(server).post(SEND).set('Authorization', expiredBearer(user.id)).send(body), 401, 'UNAUTHENTICATED');
    expect(stub.sends).toHaveLength(0);
  });

  it('GET is 405 with Allow: POST', async () => {
    expectError('4.4', await request(server).get(SEND), 405, 'METHOD_NOT_ALLOWED');
  });
});

// ---------------------------------------------------------------- 4.5.1 single mark-as-read

describe('4.5.1 POST /api/v1/messages/:id/read', () => {
  it('200s with the message, removes UNREAD in Gmail and in the live row, and is idempotent', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'r-1', ['INBOX', 'UNREAD']);

    const first = await request(server).post('/api/v1/messages/r-1/read').set('Authorization', bearerFor(user.id));
    expectOk(first, 200);
    expect((first.body as { message: Record<string, unknown> }).message).toMatchObject({ id: 'r-1', isRead: true, labelIds: ['INBOX'] });
    expect(stub.labels.get('r-1')).toEqual(['INBOX']);
    expect(await storedRow(user.id, 'r-1')).toMatchObject({ is_read: true, label_ids: ['INBOX'] });

    const second = await request(server).post('/api/v1/messages/r-1/read').set('Authorization', bearerFor(user.id));
    expectOk(second, 200);
    expect((second.body as { message: { isRead: boolean } }).message.isRead).toBe(true);
  });

  it('an id that is not stored for this user is NOT_FOUND (404), including another user’s message', async () => {
    const alice = await setup();
    const stub = makeGmailStub();
    useGmail(alice.h, stub);
    const bob = await insertUser();
    await seedWithStub(alice.h, stub, bob.id, 'bobs-1', ['INBOX', 'UNREAD']);
    expectError('4.5.1', await request(server).post('/api/v1/messages/no-such-id/read').set('Authorization', bearerFor(alice.user.id)), 404, 'NOT_FOUND');
    expectError('4.5.1', await request(server).post('/api/v1/messages/bobs-1/read').set('Authorization', bearerFor(alice.user.id)), 404, 'NOT_FOUND');
    expect(stub.labels.get('bobs-1')).toEqual(['INBOX', 'UNREAD']);
    expect((await storedRow(bob.id, 'bobs-1'))?.is_read).toBe(false);
  });

  it('a stored message that Gmail no longer has (404) is NOT_FOUND (404)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seed(h, user.id, [{ id: 'gone-in-gmail' }]); // stored, but not in the stub
    expectError('4.5.1', await request(server).post('/api/v1/messages/gone-in-gmail/read').set('Authorization', bearerFor(user.id)), 404, 'NOT_FOUND');
  });

  it('a revoked token is GMAIL_TOKEN_REVOKED (401)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.modify = revokedError();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'rv-1');
    expectError('4.5.1', await quietly(() => request(server).post('/api/v1/messages/rv-1/read').set('Authorization', bearerFor(user.id))), 401, 'GMAIL_TOKEN_REVOKED');
  });

  it('a Gmail rate limit is GMAIL_RATE_LIMITED (429)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.modify = httpError(429);
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'rl-1');
    expectError('4.5.1', await quietly(() => request(server).post('/api/v1/messages/rl-1/read').set('Authorization', bearerFor(user.id))), 429, 'GMAIL_RATE_LIMITED');
  });

  it('a Gmail 5xx is GMAIL_UPSTREAM_ERROR (502) and leaves the stored row unchanged', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.modify = httpError(500);
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'up-1');
    expectError('4.5.1', await quietly(() => request(server).post('/api/v1/messages/up-1/read').set('Authorization', bearerFor(user.id))), 502, 'GMAIL_UPSTREAM_ERROR');
    expect((await storedRow(user.id, 'up-1'))?.is_read).toBe(false);
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const { user, h } = await setup();
    h.app.messages.getMessageRow = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).post('/api/v1/messages/x-1/read').set('Authorization', bearerFor(user.id)));
    expectError('4.5.1', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });

  it('a missing or garbage token is UNAUTHENTICATED (401)', async () => {
    await setup();
    expectError('4.5.1', await request(server).post('/api/v1/messages/x-1/read'), 401, 'UNAUTHENTICATED');
    expectError('4.5.1', await request(server).post('/api/v1/messages/x-1/read').set('Authorization', 'Bearer nope'), 401, 'UNAUTHENTICATED');
  });

  it('GET is 405 with Allow: POST', async () => {
    expectError('4.5.1', await request(server).get('/api/v1/messages/x-1/read'), 405, 'METHOD_NOT_ALLOWED');
  });
});

// ---------------------------------------------------------------- 4.5.2 batch mark-as-read

const BATCH = '/api/v1/messages/read';

describe('4.5.2 POST /api/v1/messages/read', () => {
  it('200s with per-id results, removes UNREAD for every stored id, and the single-id form works too', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'b-1');
    await seedWithStub(h, stub, user.id, 'b-2');

    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['b-1', 'b-2'] });
    expectOk(res, 200);
    expect((res.body as { results: unknown[] }).results).toEqual([
      { id: 'b-1', ok: true },
      { id: 'b-2', ok: true },
    ]);
    expect((await storedRow(user.id, 'b-1'))?.is_read).toBe(true);
    expect((await storedRow(user.id, 'b-2'))?.is_read).toBe(true);

    await seedWithStub(h, stub, user.id, 'b-3');
    const one = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['b-3'] });
    expect((one.body as { results: unknown[] }).results).toEqual([{ id: 'b-3', ok: true }]);
  });

  it('an unknown id is reported per id as NOT_FOUND while the rest succeed', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'known-1');
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['known-1', 'unknown-1'] });
    expectOk(res, 200);
    const results = (res.body as { results: Array<Record<string, unknown>> }).results;
    expect(results[0]).toEqual({ id: 'known-1', ok: true });
    expect(results[1]).toMatchObject({ id: 'unknown-1', ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('when every id is unknown the response is still 200 with every result ok: false', async () => {
    const { user, h } = await setup();
    useGmail(h, makeGmailStub());
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['nope-1', 'nope-2'] });
    expectOk(res, 200);
    const results = (res.body as { results: Array<{ ok: boolean }> }).results;
    expect(results.map((r) => r.ok)).toEqual([false, false]);
  });

  it('another user’s ids are reported NOT_FOUND and not changed', async () => {
    const alice = await setup();
    const stub = makeGmailStub();
    useGmail(alice.h, stub);
    const bob = await insertUser();
    await seedWithStub(alice.h, stub, bob.id, 'theirs-1');
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(alice.user.id)).send({ ids: ['theirs-1'] });
    expect((res.body as { results: Array<{ ok: boolean }> }).results[0].ok).toBe(false);
    expect((await storedRow(bob.id, 'theirs-1'))?.is_read).toBe(false);
  });

  it.each([
    ['an empty array', []],
    ['more than 100 ids', Array.from({ length: 101 }, (_, i) => `id-${i}`)],
    ['duplicate ids', ['a-1', 'a-1']],
    ['a non-string id', ['a-1', 7]],
    ['an empty-string id', ['']],
  ])('%s is VALIDATION_FAILED (400)', async (_label, ids) => {
    const { user, h } = await setup();
    useGmail(h, makeGmailStub());
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids });
    expectError('4.5.2', res, 400, 'VALIDATION_FAILED');
    expect(fieldsOf(res)).toHaveProperty('ids');
  });

  it('a body with no ids array, or a non-object body, is VALIDATION_FAILED (400)', async () => {
    const { user, h } = await setup();
    useGmail(h, makeGmailStub());
    expectError('4.5.2', await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({}), 400, 'VALIDATION_FAILED');
    expectError('4.5.2', await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: 'a-1' }), 400, 'VALIDATION_FAILED');
  });

  it('an id stored here but gone from Gmail is reported NOT_FOUND per id; the others are still marked read (200)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bg-1');
    await seedWithStub(h, stub, user.id, 'bg-2');
    await seedWithStub(h, stub, user.id, 'bg-3');
    stub.labels.delete('bg-2'); // deleted in Gmail, still stored here
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['bg-1', 'bg-2', 'bg-3'] });
    expectOk(res, 200);
    const results = (res.body as { results: Array<{ id: string; ok: boolean; error?: { code: string } }> }).results;
    expect(results.map((r) => [r.id, r.ok, r.error?.code])).toEqual([
      ['bg-1', true, undefined],
      ['bg-2', false, 'NOT_FOUND'],
      ['bg-3', true, undefined],
    ]);
    expect((await storedRow(user.id, 'bg-1'))?.is_read).toBe(true);
    expect((await storedRow(user.id, 'bg-3'))?.is_read).toBe(true);
    expect((await storedRow(user.id, 'bg-2'))?.is_read).toBe(false); // left as it was
  });

  it('a single stored id that Gmail no longer has is also a per-id NOT_FOUND inside a 200', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bg-only');
    stub.labels.delete('bg-only');
    const res = await request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['bg-only'] });
    expectOk(res, 200);
    expect((res.body as { results: unknown[] }).results).toEqual([
      { id: 'bg-only', ok: false, error: { code: 'NOT_FOUND', message: expect.any(String) } },
    ]);
  });

  it('a revoked token is GMAIL_TOKEN_REVOKED (401)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.batchModify = revokedError();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bt-1');
    await seedWithStub(h, stub, user.id, 'bt-2');
    // Two ids: a single id takes messages.modify, not batchModify.
    expectError('4.5.2', await quietly(() => request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['bt-1', 'bt-2'] })), 401, 'GMAIL_TOKEN_REVOKED');
  });

  it('a Gmail rate limit is GMAIL_RATE_LIMITED (429)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.batchModify = httpError(429);
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bl-1');
    await seedWithStub(h, stub, user.id, 'bl-2');
    expectError('4.5.2', await quietly(() => request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['bl-1', 'bl-2'] })), 429, 'GMAIL_RATE_LIMITED');
  });

  it('a Gmail 5xx is GMAIL_UPSTREAM_ERROR (502) and no stored rows change', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    stub.fail.batchModify = httpError(500);
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bu-1');
    await seedWithStub(h, stub, user.id, 'bu-2');
    expectError('4.5.2', await quietly(() => request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['bu-1', 'bu-2'] })), 502, 'GMAIL_UPSTREAM_ERROR');
    expect((await storedRow(user.id, 'bu-1'))?.is_read).toBe(false);
    expect((await storedRow(user.id, 'bu-2'))?.is_read).toBe(false);
  });

  it('an unhandled failure is INTERNAL_ERROR with no internals leaked', async () => {
    const { user, h } = await setup();
    h.app.messages.getMessageRow = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).post(BATCH).set('Authorization', bearerFor(user.id)).send({ ids: ['x-1'] }));
    expectError('4.5.2', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });

  it('a missing or garbage token is UNAUTHENTICATED (401)', async () => {
    await setup();
    expectError('4.5.2', await request(server).post(BATCH).send({ ids: ['x-1'] }), 401, 'UNAUTHENTICATED');
    expectError('4.5.2', await request(server).post(BATCH).set('Authorization', 'Bearer nope').send({ ids: ['x-1'] }), 401, 'UNAUTHENTICATED');
  });

  it('GET is 405 with Allow: POST', async () => {
    expectError('4.5.2', await request(server).get(BATCH), 405, 'METHOD_NOT_ALLOWED');
  });
});

// ---------------------------------------------------------------- 4.6 Pub/Sub webhook

const WEBHOOK = '/webhook/gmail';

describe('4.6 POST /webhook/gmail', () => {
  it('200s with no body before any processing, and the delta is applied in the background', async () => {
    const { user, h } = await setup({ historyId: '100' });
    const res = await request(server).post(WEBHOOK).query({ token: h.app.config.pubsubVerificationToken }).send(pushBody(user.email ?? '', '700'));
    expectOk(res, 200);
    expect(res.text).toBe('');
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(h.mailbox.calls).toContain('listChanges');
    expect((await userRow(user.googleId)).history_id).toBe('700');
  });

  it('an unknown account or a malformed envelope is acknowledged with 200', async () => {
    const { h } = await setup();
    const token = h.app.config.pubsubVerificationToken;
    expectOk(await request(server).post(WEBHOOK).query({ token }).send(pushBody('nobody@vibemail.test', '700')), 200);
    expectOk(await request(server).post(WEBHOOK).query({ token }).send({ message: { data: '%%%' } }), 200);
    await Promise.all(background);
  });

  it('a wrong or missing verification token is WEBHOOK_UNAUTHENTICATED (401) and no work is started', async () => {
    const { user, h } = await setup({ historyId: '100' });
    expectError('4.6', await request(server).post(WEBHOOK).query({ token: 'wrong' }).send(pushBody(user.email ?? '', '700')), 401, 'WEBHOOK_UNAUTHENTICATED');
    expectError('4.6', await request(server).post(WEBHOOK).send(pushBody(user.email ?? '', '700')), 401, 'WEBHOOK_UNAUTHENTICATED');
    expect(background).toHaveLength(0);
    expect(h.mailbox.calls).toHaveLength(0);
    expect((await userRow(user.googleId)).history_id).toBe('100');
  });

  it('an unhandled failure before the acknowledgement is INTERNAL_ERROR with no internals leaked', async () => {
    const { h } = await setup();
    Object.defineProperty(h.app, 'config', {
      get() {
        throw new Error('SECRET-INTERNAL-DETAIL');
      },
    });
    const res = await quietly(() => request(server).post(WEBHOOK).query({ token: 'anything' }).send(pushBody('x@y.test', '1')));
    expectError('4.6', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });

  it('GET is 405 with Allow: POST, and the webhook sends no CORS headers', async () => {
    const { h } = await setup();
    const get = await request(server).get(WEBHOOK).query({ token: h.app.config.pubsubVerificationToken });
    expectError('4.6', get, 405, 'METHOD_NOT_ALLOWED');
    expect(get.headers.allow).toBe('POST');
    const ok = await request(server).post(WEBHOOK).query({ token: h.app.config.pubsubVerificationToken }).set('Origin', FRONTEND).send(pushBody('nobody@vibemail.test', '1'));
    expect(ok.headers['access-control-allow-origin']).toBeUndefined();
    await Promise.all(background);
  });
});

// ---------------------------------------------------------------- 4.7 daily watch renewal

const CRON_PATH = '/api/cron/renew-watch';

describe('4.7 GET /api/cron/renew-watch', () => {
  it('renews only accounts whose watch is null or within 24 hours, skips reauth_required, and leaves history_id alone', async () => {
    const { h } = await setup();
    const dueNull = await insertUser({ watchExpiry: null, historyId: '100' });
    const dueSoon = await insertUser({ watchExpiry: seconds(3600_000), historyId: '100' });
    const notDue = await insertUser({ watchExpiry: seconds(2 * 86400_000), historyId: '100' });
    const flagged = await insertUser({ watchExpiry: null, reauthRequired: true });
    h.cronScope = [dueNull.googleId, dueSoon.googleId, notDue.googleId, flagged.googleId];
    h.mailbox.watchExpiresAt = seconds(7 * 86400_000);
    const notDueBefore = Date.parse((await userRow(notDue.googleId)).watch_expiry as string);

    const res = await request(server).get(CRON_PATH).set('Authorization', CRON);
    expectOk(res, 200);
    const body = res.body as { accounts: number; watchRenewed: number; reauthRequired: number; failed: number };
    expect(Object.keys(body).sort()).toEqual(['accounts', 'failed', 'reauthRequired', 'staleAccounts', 'staleFailed', 'staleSynced', 'watchRenewed']);
    expect(body.accounts).toBe(2);
    expect(body.watchRenewed + body.reauthRequired + body.failed).toBe(body.accounts);

    const expected = Date.parse(h.mailbox.watchExpiresAt);
    for (const user of [dueNull, dueSoon]) {
      const row = await userRow(user.googleId);
      expect(Date.parse(row.watch_expiry as string)).toBe(expected);
      expect(row.history_id).toBe('100');
    }
    expect(Date.parse((await userRow(notDue.googleId)).watch_expiry as string)).toBe(notDueBefore);
    expect((await userRow(flagged.googleId)).watch_expiry).toBeNull();
    expect(h.mailbox.calls.filter((c) => c === 'watchChanges').length).toBeGreaterThanOrEqual(2);
  });

  it('POST is accepted too, so the job can be run by hand', async () => {
    const { h } = await setup();
    h.cronScope = [];
    expectOk(await request(server).post(CRON_PATH).set('Authorization', CRON), 200);
  });

  it('a Gmail token revoked for one account flags it (reauth_required) while others are still renewed; other failures are counted', async () => {
    const { h } = await setup();
    const revoked = await insertUser({ watchExpiry: null });
    const broken = await insertUser({ watchExpiry: null });
    const healthy = await insertUser({ watchExpiry: null });
    h.cronScope = [revoked.googleId, broken.googleId, healthy.googleId];
    h.mailbox.watchFailures = {
      [revoked.googleId]: new ProviderError('token_revoked', 'revoked'),
      [broken.googleId]: new ProviderError('upstream', 'Google 500'),
    };
    h.mailbox.watchExpiresAt = seconds(7 * 86400_000);
    const res = await quietly(() => request(server).get(CRON_PATH).set('Authorization', CRON));
    expectOk(res, 200);
    const body = res.body as { reauthRequired: number; failed: number; watchRenewed: number };
    expect(body).toMatchObject({ accounts: 3, watchRenewed: 1, reauthRequired: 1, failed: 1, staleAccounts: 0 });
    expect((await userRow(revoked.googleId)).reauth_required).toBe(true);
    expect((await userRow(broken.googleId)).reauth_required).toBe(false);
    expect(Date.parse((await userRow(healthy.googleId)).watch_expiry as string)).toBe(Date.parse(h.mailbox.watchExpiresAt));
  });

  it('A7 fallback: catches up accounts with no sync in 24 hours from their stored history_id and leaves recent and flagged ones alone', async () => {
    const { h } = await setup();
    const hoursAgo = (n: number): string => new Date(Date.now() - n * 3600_000).toISOString();
    const stale = await insertUser({ historyId: '100', lastSyncedAt: hoursAgo(30), watchExpiry: seconds(3 * 86400_000) });
    const never = await insertUser({ historyId: '200', lastSyncedAt: null, watchExpiry: seconds(3 * 86400_000) });
    const fresh = await insertUser({ historyId: '300', lastSyncedAt: hoursAgo(2), watchExpiry: seconds(3 * 86400_000) });
    const flagged = await insertUser({ historyId: '400', lastSyncedAt: hoursAgo(90), reauthRequired: true });
    h.cronScope = [stale.googleId, never.googleId, fresh.googleId, flagged.googleId];
    const freshBefore = await userRow(fresh.googleId);

    const res = await request(server).get(CRON_PATH).set('Authorization', CRON);
    expectOk(res, 200);
    expect(res.body).toMatchObject({ accounts: 0, staleAccounts: 2, staleSynced: 2, staleFailed: 0, reauthRequired: 0 });

    for (const user of [stale, never]) {
      const row = await userRow(user.googleId);
      expect(row.history_id).toBe('600'); // the cursor from the Gmail delta
      expect(Date.now() - Date.parse(row.last_synced_at as string)).toBeLessThan(60_000);
    }
    expect(await userRow(fresh.googleId)).toMatchObject({ history_id: '300', last_synced_at: freshBefore.last_synced_at });
    expect(await userRow(flagged.googleId)).toMatchObject({ history_id: '400', reauth_required: true });
    expect(h.mailbox.calls.filter((c) => c === 'listChanges')).toHaveLength(2);
    expect(h.mailbox.calls).not.toContain('watchChanges'); // watches were not due
  });

  it('A7 fallback: stores the messages and removes the deletions the delta reports, in the live tables', async () => {
    const { h } = await setup();
    const user = await insertUser({ historyId: '100', lastSyncedAt: new Date(Date.now() - 40 * 3600_000).toISOString(), watchExpiry: seconds(3 * 86400_000) });
    h.cronScope = [user.googleId];
    await seed(h, user.id, [{ id: 'stays' }, { id: 'goes' }]);
    h.mailbox.inbox = [providerMessage('arrived', { subject: 'caught up by the daily job' })];
    h.app.openMailbox = (u) => {
      const base = makeMailbox(h.mailbox, u);
      return { ...base, listChanges: async () => ({ added: ['arrived'], changed: [], deleted: ['goes'], nextSyncCursor: '650' }) };
    };
    expectOk(await request(server).get(CRON_PATH).set('Authorization', CRON), 200);
    expect(await storedRow(user.id, 'arrived')).toMatchObject({ subject: 'caught up by the daily job' });
    expect(await storedRow(user.id, 'goes')).toBeNull();
    expect(await storedRow(user.id, 'stays')).not.toBeNull();
    expect((await userRow(user.googleId)).history_id).toBe('650');
  });

  it('A7 fallback: a revoked token flags the stale account (counted in reauthRequired); another failure is counted in staleFailed', async () => {
    const { h } = await setup();
    const old = new Date(Date.now() - 40 * 3600_000).toISOString();
    const revoked = await insertUser({ lastSyncedAt: old, watchExpiry: seconds(3 * 86400_000) });
    const broken = await insertUser({ lastSyncedAt: old, watchExpiry: seconds(3 * 86400_000) });
    const healthy = await insertUser({ lastSyncedAt: old, watchExpiry: seconds(3 * 86400_000) });
    h.cronScope = [revoked.googleId, broken.googleId, healthy.googleId];
    h.app.openMailbox = (u) => {
      const base = makeMailbox(h.mailbox, u);
      return {
        ...base,
        listChanges: async () => {
          if (u.googleId === revoked.googleId) throw new ProviderError('token_revoked', 'revoked');
          if (u.googleId === broken.googleId) throw new ProviderError('upstream', 'Google 500');
          return { added: [], changed: [], deleted: [], nextSyncCursor: '600' };
        },
      };
    };
    const res = await quietly(() => request(server).get(CRON_PATH).set('Authorization', CRON));
    expectOk(res, 200);
    expect(res.body).toMatchObject({ staleAccounts: 3, staleSynced: 1, staleFailed: 1, reauthRequired: 1 });
    expect((await userRow(revoked.googleId)).reauth_required).toBe(true);
    expect((await userRow(broken.googleId)).reauth_required).toBe(false);
    expect((await userRow(healthy.googleId)).history_id).toBe('600');
  });

  it('a missing, wrong or non-Bearer secret is UNAUTHENTICATED (401), and when CRON_SECRET is unset everything is rejected', async () => {
    const { h } = await setup();
    const due = await insertUser({ watchExpiry: null });
    expectError('4.7', await request(server).get(CRON_PATH), 401, 'UNAUTHENTICATED');
    expectError('4.7', await request(server).get(CRON_PATH).set('Authorization', 'Bearer not-the-secret'), 401, 'UNAUTHENTICATED');
    expectError('4.7', await request(server).get(CRON_PATH).set('Authorization', 'Basic integration-cron-secret'), 401, 'UNAUTHENTICATED');
    h.app.config.cronSecret = undefined;
    expectError('4.7', await request(server).get(CRON_PATH).set('Authorization', CRON), 401, 'UNAUTHENTICATED');
    expect((await userRow(due.googleId)).watch_expiry).toBeNull();
  });

  it('PUT is 405 with Allow: GET, POST', async () => {
    const res = await request(server).put(CRON_PATH).set('Authorization', CRON);
    expectError('4.7', res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET, POST');
  });

  it('an unhandled failure outside per-account processing is INTERNAL_ERROR with no internals leaked', async () => {
    const { h } = await setup();
    h.app.users.listUsersNeedingWatchRenewal = async () => {
      throw new Error('SECRET-INTERNAL-DETAIL');
    };
    const res = await quietly(() => request(server).get(CRON_PATH).set('Authorization', CRON));
    expectError('4.7', res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('SECRET-INTERNAL-DETAIL');
  });
});

// ---------------------------------------------------------------- 4.5.3 mark as unread

describe('4.5.3 POST /api/v1/messages/:id/unread and /api/v1/messages/unread', () => {
  it('single: adds UNREAD in Gmail and in the live row, is idempotent, and read then unread round-trips', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'u-1', ['INBOX']);
    const auth = bearerFor(user.id);

    const first = await request(server).post('/api/v1/messages/u-1/unread').set('Authorization', auth);
    expectOk(first, 200);
    expect((first.body as { message: Record<string, unknown> }).message).toMatchObject({ id: 'u-1', isRead: false });
    expect(stub.labels.get('u-1')).toContain('UNREAD');
    expect(await storedRow(user.id, 'u-1')).toMatchObject({ is_read: false });
    expect((await storedRow(user.id, 'u-1'))?.label_ids).toContain('UNREAD');

    expectOk(await request(server).post('/api/v1/messages/u-1/unread').set('Authorization', auth), 200); // idempotent
    expect(stub.labels.get('u-1')?.filter((l) => l === 'UNREAD')).toHaveLength(1);

    expectOk(await request(server).post('/api/v1/messages/u-1/read').set('Authorization', auth), 200);
    expect(await storedRow(user.id, 'u-1')).toMatchObject({ is_read: true });
    expectOk(await request(server).post('/api/v1/messages/u-1/unread').set('Authorization', auth), 200);
    expect(await storedRow(user.id, 'u-1')).toMatchObject({ is_read: false });
  });

  it('single: unknown, another user’s, or Gmail-deleted ids are NOT_FOUND (404)', async () => {
    const alice = await setup();
    const stub = makeGmailStub();
    useGmail(alice.h, stub);
    const bob = await insertUser();
    await seedWithStub(alice.h, stub, bob.id, 'bobs-u', ['INBOX']);
    await seed(alice.h, alice.user.id, [{ id: 'gone-u', labels: ['INBOX'] }]);
    const auth = bearerFor(alice.user.id);
    expectError('4.5.3', await request(server).post('/api/v1/messages/nope/unread').set('Authorization', auth), 404, 'NOT_FOUND');
    expectError('4.5.3', await request(server).post('/api/v1/messages/bobs-u/unread').set('Authorization', auth), 404, 'NOT_FOUND');
    expectError('4.5.3', await request(server).post('/api/v1/messages/gone-u/unread').set('Authorization', auth), 404, 'NOT_FOUND');
    expect(stub.labels.get('bobs-u')).toEqual(['INBOX']);
  });

  it('single: auth, method and Gmail failures use the contract envelope', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'u-err', ['INBOX']);
    expectError('4.5.3', await request(server).post('/api/v1/messages/u-err/unread'), 401, 'UNAUTHENTICATED');
    const get = await request(server).get('/api/v1/messages/u-err/unread');
    expectError('4.5.3', get, 405, 'METHOD_NOT_ALLOWED');
    expect(get.headers.allow).toBe('POST');
    stub.fail.modify = httpError(429);
    expectError('4.5.3', await quietly(() => request(server).post('/api/v1/messages/u-err/unread').set('Authorization', bearerFor(user.id))), 429, 'GMAIL_RATE_LIMITED');
    stub.fail.modify = httpError(500);
    expectError('4.5.3', await quietly(() => request(server).post('/api/v1/messages/u-err/unread').set('Authorization', bearerFor(user.id))), 502, 'GMAIL_UPSTREAM_ERROR');
    expect((await storedRow(user.id, 'u-err'))?.is_read).toBe(true);
    // Last: a revoked token flags the account for re-authentication, which then applies to every later request.
    stub.fail.modify = revokedError();
    expectError('4.5.3', await quietly(() => request(server).post('/api/v1/messages/u-err/unread').set('Authorization', bearerFor(user.id))), 401, 'GMAIL_TOKEN_REVOKED');
  });

  it('batch: marks the known ids unread, reports unknown and Gmail-deleted ids per id (200)', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bu-a', ['INBOX']);
    await seedWithStub(h, stub, user.id, 'bu-b', ['INBOX']);
    await seedWithStub(h, stub, user.id, 'bu-gone', ['INBOX']);
    stub.labels.delete('bu-gone');
    const res = await request(server).post('/api/v1/messages/unread').set('Authorization', bearerFor(user.id)).send({ ids: ['bu-a', 'bu-gone', 'nope', 'bu-b'] });
    expectOk(res, 200);
    const results = (res.body as { results: Array<{ id: string; ok: boolean; error?: { code: string } }> }).results;
    expect(results.map((r) => [r.id, r.ok, r.error?.code])).toEqual([
      ['bu-a', true, undefined],
      ['bu-gone', false, 'NOT_FOUND'],
      ['nope', false, 'NOT_FOUND'],
      ['bu-b', true, undefined],
    ]);
    expect(await storedRow(user.id, 'bu-a')).toMatchObject({ is_read: false });
    expect(await storedRow(user.id, 'bu-b')).toMatchObject({ is_read: false });
    expect(stub.labels.get('bu-a')).toContain('UNREAD');
  });

  it('batch: validation, auth, method and Gmail failures use the contract envelope', async () => {
    const { user, h } = await setup();
    const stub = makeGmailStub();
    useGmail(h, stub);
    await seedWithStub(h, stub, user.id, 'bv-1', ['INBOX']);
    await seedWithStub(h, stub, user.id, 'bv-2', ['INBOX']);
    const auth = bearerFor(user.id);
    for (const ids of [[], ['a', 'a'], [1], Array.from({ length: 101 }, (_, i) => `id-${i}`)]) {
      const res = await request(server).post('/api/v1/messages/unread').set('Authorization', auth).send({ ids });
      expectError('4.5.3', res, 400, 'VALIDATION_FAILED');
      expect(fieldsOf(res)).toHaveProperty('ids');
    }
    expectError('4.5.3', await request(server).post('/api/v1/messages/unread').send({ ids: ['x'] }), 401, 'UNAUTHENTICATED');
    expectError('4.5.3', await request(server).get('/api/v1/messages/unread'), 405, 'METHOD_NOT_ALLOWED');
    stub.fail.batchModify = httpError(500);
    expectError('4.5.3', await quietly(() => request(server).post('/api/v1/messages/unread').set('Authorization', auth).send({ ids: ['bv-1', 'bv-2'] })), 502, 'GMAIL_UPSTREAM_ERROR');
    expect((await storedRow(user.id, 'bv-1'))?.is_read).toBe(true);
  });
});

// ---------------------------------------------------------------- CORS and method handling

describe('CORS preflight and method handling', () => {
  it.each([
    ['/api/v1/messages'],
    ['/api/v1/messages/send'],
    ['/api/v1/messages/read'],
  ])('OPTIONS %s answers 204 with the frontend origin only (never *) and the Authorization and Content-Type headers', async (path) => {
    const res = await request(server).options(path).set('Origin', 'https://evil.example.com').set('Access-Control-Request-Method', 'POST');
    expectOk(res, 204);
    expect(res.headers['access-control-allow-origin']).toBe(FRONTEND);
    expect(res.headers['access-control-allow-headers']).toMatch(/Authorization/);
    expect(res.headers['access-control-allow-headers']).toMatch(/Content-Type/);
    expect(res.text).toBe('');
  });

  it.each([
    ['4.1', 'post', '/api/v1/auth/google/start', 'GET'],
    ['4.2', 'post', '/api/v1/auth/google/callback', 'GET'],
    ['4.3', 'post', '/api/v1/messages', 'GET'],
    ['4.4', 'get', '/api/v1/messages/send', 'POST'],
    ['4.5.1', 'get', '/api/v1/messages/abc/read', 'POST'],
    ['4.5.2', 'get', '/api/v1/messages/read', 'POST'],
    ['4.6', 'get', '/webhook/gmail', 'POST'],
    ['4.7', 'put', '/api/cron/renew-watch', 'GET, POST'],
  ] as const)('%s rejects the wrong method (%s %s) with 405 and Allow: %s', async (section, method, path, allow) => {
    const req = method === 'get' ? request(server).get(path) : method === 'post' ? request(server).post(path) : request(server).put(path);
    const res = await req.set('Authorization', CRON);
    expectError(section, res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe(allow);
  });
});

// ---------------------------------------------------------------- coverage of CONTRACT.md §4

/** Every row `| \`CODE\` | 123 |` under a §4 heading, as "section:CODE:status". */
function contractErrorPairs(): string[] {
  const pairs: string[] = [];
  let section: string | null = null;
  for (const line of readFileSync(CONTRACT, 'utf8').split('\n')) {
    const heading = /^(###|####) (4\.\d(?:\.\d)?)\b/.exec(line);
    if (heading) {
      section = heading[2];
      continue;
    }
    if (/^#{1,3} /.test(line)) {
      section = null;
      continue;
    }
    const row = /^\| `([A-Z_]+)` \| (\d{3}) \|/.exec(line);
    if (row && section) pairs.push(`${section}:${row[1]}:${row[2]}`);
  }
  return pairs;
}

describe('coverage', () => {
  it('covers every error code in CONTRACT.md §4', () => {
    const pairs = contractErrorPairs();
    expect(pairs.length).toBeGreaterThan(30); // the parser found the tables
    const missing = pairs.filter((pair) => !observed.has(pair));
    if (missing.length > 0) {
      throw new Error(`CONTRACT.md §4 error codes never triggered by a test (${missing.length}):\n  ${missing.join('\n  ')}`);
    }
  });

  it('observed every HTTP status the contract uses', () => {
    const required = [200, 201, 204, 302, 400, 401, 403, 404, 405, 429, 500, 502];
    const missing = required.filter((status) => !statuses.has(status));
    if (missing.length > 0) {
      throw new Error(`HTTP statuses never observed: ${missing.join(', ')}`);
    }
  });
});
