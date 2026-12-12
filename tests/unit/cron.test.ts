import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { setAppForTests } from '../../src/app';
import { renewWatches, RENEW_WINDOW_MS } from '../../src/cron/renewWatch';
import { ERROR_STATUS } from '../../src/http/envelope';
import { ProviderError } from '../../src/providers/errors';
import { verifyCronSecret } from '../../src/routes/cron';
import { makeHarness, makeMailbox, makeUser, type Harness } from '../helpers/fakes';
import { createTestServer } from '../helpers/server';

jest.mock('@vercel/functions', () => ({ waitUntil: () => undefined }));

const NOW = new Date('2024-05-05T06:00:00.000Z');
const hours = (n: number): string => new Date(NOW.getTime() + n * 3600_000).toISOString();
const server = createTestServer();
let h: Harness;

const deps = (hh: Harness) => ({
  users: hh.users,
  openMailbox: (user: Parameters<typeof makeMailbox>[1]) => {
    (hh.mailbox.opened ??= []).push((user as { googleId: string }).googleId);
    return makeMailbox(hh.mailbox, user);
  },
  now: () => NOW,
  log: (message: string) => hh.logs.push(message),
});

function users(...specs: Array<[string, Partial<ReturnType<typeof makeUser>>]>): ReturnType<typeof makeUser>[] {
  return specs.map(([n, o]) => makeUser({ id: `u${n}`, googleId: `g${n}`, email: `${n}@example.com`, ...o }));
}

beforeEach(() => {
  h = makeHarness({ users: [] });
  h.mailbox.watchExpiresAt = hours(24 * 7);
  setAppForTests(h.app);
});
afterAll(() => setAppForTests(undefined));

describe('vercel.json crons', () => {
  it('has a single daily entry for /api/cron/renew-watch at 06:00 and keeps the webhook rewrite', () => {
    const config = JSON.parse(readFileSync(join(__dirname, '../../vercel.json'), 'utf8')) as { crons: unknown[]; rewrites: unknown[] };
    expect(config.crons).toEqual([{ path: '/api/cron/renew-watch', schedule: '0 6 * * *' }]);
    expect(config.rewrites).toContainEqual({ source: '/webhook/gmail', destination: '/api/webhook/gmail' });
  });
});

describe('watch renewal (renewWatches)', () => {
  it('renews only accounts whose watch expires within 24 hours, including expired and never-registered ones', async () => {
    h.users.rows.clear();
    for (const u of users(
      ['soon', { watchExpiry: hours(10) }],
      ['edge', { watchExpiry: hours(23.9) }],
      ['expired', { watchExpiry: hours(-5) }],
      ['never', { watchExpiry: null }],
      ['later', { watchExpiry: hours(30) }],
      ['week', { watchExpiry: hours(24 * 6) }],
    )) h.users.rows.set(u.id, u);
    const summary = await renewWatches(deps(h));
    expect(summary).toEqual({ accounts: 4, watchRenewed: 4, reauthRequired: 0, failed: 0 });
    expect([...(h.mailbox.opened ?? [])].sort()).toEqual(['gedge', 'gexpired', 'gnever', 'gsoon']);
    expect(RENEW_WINDOW_MS).toBe(24 * 3600_000);
  });

  it('calls users.watch for each account and stores the new expiry, leaving history_id and last_synced_at alone', async () => {
    const [u] = users(['a', { watchExpiry: hours(1), historyId: '321', lastSyncedAt: '2024-05-04T00:00:00.000Z' }]);
    h.users.rows.set(u.id, u);
    await renewWatches(deps(h));
    expect(h.mailbox.calls).toEqual(['watchChanges']);
    expect(h.users.watchExpiryWrites).toEqual([{ googleId: 'ga', watchExpiry: hours(24 * 7) }]);
    expect(h.users.rows.get('ua')).toMatchObject({ watchExpiry: hours(24 * 7), historyId: '321', lastSyncedAt: '2024-05-04T00:00:00.000Z' });
  });

  it('skips accounts flagged reauth_required', async () => {
    const [u] = users(['a', { watchExpiry: hours(1), reauthRequired: true }]);
    h.users.rows.set(u.id, u);
    expect(await renewWatches(deps(h))).toEqual({ accounts: 0, watchRenewed: 0, reauthRequired: 0, failed: 0 });
    expect(h.mailbox.calls).toEqual([]);
  });

  it('flags a revoked token, logs other failures, and carries on with the remaining accounts', async () => {
    for (const u of users(['a', { watchExpiry: hours(1) }], ['b', { watchExpiry: hours(2) }], ['c', { watchExpiry: hours(3) }], ['d', { watchExpiry: hours(4) }])) h.users.rows.set(u.id, u);
    h.mailbox.watchFailures = {
      ga: new ProviderError('token_revoked', 'revoked'),
      gb: new ProviderError('rate_limited', 'slow'),
      gc: new ProviderError('upstream', '503'),
    };
    const summary = await renewWatches(deps(h));
    expect(summary).toEqual({ accounts: 4, watchRenewed: 1, reauthRequired: 1, failed: 2 });
    expect(h.users.rows.get('ua')?.reauthRequired).toBe(true);
    expect(h.users.rows.get('ub')?.reauthRequired).toBe(false);
    expect(h.users.rows.get('ud')?.watchExpiry).toBe(hours(24 * 7));
    expect(h.mailbox.flushes).toBe(4);
  });

  it('visits each account once per run', async () => {
    for (const u of users(['a', { watchExpiry: null }], ['b', { watchExpiry: null }])) h.users.rows.set(u.id, u);
    await renewWatches(deps(h));
    expect(h.mailbox.opened).toEqual(['ga', 'gb']);
  });

  it('does nothing when no account is due', async () => {
    expect(await renewWatches(deps(h))).toEqual({ accounts: 0, watchRenewed: 0, reauthRequired: 0, failed: 0 });
  });
});

describe('GET /api/cron/renew-watch', () => {
  const call = (auth?: string, method: 'get' | 'post' = 'get') => {
    const r = request(server)[method]('/api/cron/renew-watch');
    return auth ? r.set('Authorization', auth) : r;
  };

  it('rejects a missing or wrong secret with the envelope, without doing any work', async () => {
    const [u] = users(['a', { watchExpiry: hours(1) }]);
    h.users.rows.set(u.id, u);
    for (const auth of [undefined, 'Bearer nope', 'Bearer', 'Basic cron-secret', 'cron-secret']) {
      const res = await call(auth);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
      expect(Object.keys(res.body)).toEqual(['error']);
      expect(ERROR_STATUS[res.body.error.code as keyof typeof ERROR_STATUS]).toBe(401);
    }
    expect(h.mailbox.calls).toEqual([]);
  });

  it('fails closed when CRON_SECRET is not configured', async () => {
    h.app.config.cronSecret = undefined;
    expect((await call('Bearer ')).status).toBe(401);
    expect((await call('Bearer undefined')).status).toBe(401);
    expect(verifyCronSecret('Bearer x', undefined)).toBe(false);
    expect(verifyCronSecret('Bearer x', '')).toBe(false);
  });

  it('runs the renewal with the correct secret (GET as Vercel Cron sends it, or POST by hand) and returns the summary', async () => {
    const [u] = users(['a', { watchExpiry: hours(1) }]);
    h.users.rows.set(u.id, u);
    const res = await call('Bearer cron-secret');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accounts: 1, watchRenewed: 1, reauthRequired: 0, failed: 0, staleAccounts: 1, staleSynced: 1, staleFailed: 0 });
    expect((await call('Bearer cron-secret', 'post')).status).toBe(200);
    expect((await request(server).delete('/api/cron/renew-watch').set('Authorization', 'Bearer cron-secret')).status).toBe(405);
  });
});
