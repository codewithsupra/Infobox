// Pub/Sub webhook receiver against the live database. The real history reader (listGmailChanges), the real
// mailbox session (createGmailMailbox) and the real users/messages stores run; only the Gmail API is faked.
import request from 'supertest';
import { setAppForTests } from '../../src/app';
import type { GmailApi } from '../../src/providers/gmail/auth';
import type { GmailMessage } from '../../src/providers/gmail/messages';
import type { GmailHistoryRecord } from '../../src/providers/gmail/history';
import { createGmailMailbox } from '../../src/providers/gmail/session';
import { processNotification, handleGmailPush, type GmailWebhookDeps } from '../../src/webhook/gmail';
import { providerMessage } from '../helpers/fakes';
import { createTestServer } from '../helpers/server';
import { cleanupTestData, insertUser, makeLiveApp, newIdentity, supabase, type LiveHarness } from './helpers/live';

const background: Array<Promise<unknown>> = [];
jest.mock('@vercel/functions', () => ({
  waitUntil: (promise: Promise<unknown>) => {
    background.push(promise);
  },
}));

afterAll(async () => {
  setAppForTests(undefined);
  await cleanupTestData();
});

const server = createTestServer();
const b64u = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const push = (emailAddress: string, historyId: string | number): object => ({
  message: { data: b64u({ emailAddress, historyId }), messageId: 'pubsub-1', publishTime: '2024-01-01T00:00:00Z' },
  subscription: 'projects/x/subscriptions/gmail-push',
});

/** An error shaped like the googleapis/gaxios errors that mapGoogleError reads. */
function httpError(status: number, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`Request failed with status ${status}`), { response: { status, data: {}, headers } });
}
function revokedError(): Error {
  return Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });
}

interface HistoryPage {
  history: GmailHistoryRecord[];
  historyId: string;
  next?: string;
}

/** A fake Gmail: history pages, messages by id, a profile and a message list. Records every call it receives. */
class FakeGmail {
  readonly historyCalls: Array<{ startHistoryId: string; pageToken?: string }> = [];
  readonly getCalls: Array<{ id: string; format: string }> = [];
  readonly messages = new Map<string, GmailMessage>();
  listIds: string[] = [];
  pages: HistoryPage[] = [];
  historyError?: unknown;
  historyGate?: Promise<void>;
  profileHistoryId = '900';
  readonly api: GmailApi;

  constructor() {
    const history = {
      list: async (params: { startHistoryId: string; pageToken?: string; maxResults?: number }) => {
        this.historyCalls.push({ startHistoryId: params.startHistoryId, ...(params.pageToken ? { pageToken: params.pageToken } : {}) });
        if (this.historyGate) await this.historyGate;
        if (this.historyError) throw this.historyError;
        const page = this.pages[params.pageToken ? Number(params.pageToken) : 0];
        return { data: { history: page.history, nextPageToken: page.next ?? null, historyId: page.historyId } };
      },
    };
    const messages = {
      list: async (params: { maxResults?: number }) => ({
        data: { messages: this.listIds.slice(0, params.maxResults ?? 500).map((id) => ({ id })), nextPageToken: null },
      }),
      get: async (params: { id: string; format: string }) => {
        this.getCalls.push({ id: params.id, format: params.format });
        const found = this.messages.get(params.id);
        if (!found) throw httpError(404);
        return { data: found };
      },
    };
    const getProfile = async () => ({ data: { historyId: this.profileHistoryId } });
    this.api = { users: { history, messages, getProfile } } as unknown as GmailApi;
  }

  /** Puts a message in the fake mailbox (the state Gmail would report for it). */
  put(id: string, labelIds: string[] = ['INBOX', 'UNREAD'], subject = `subject ${id}`): void {
    this.messages.set(id, {
      id,
      threadId: `thread-${id}`,
      historyId: '150',
      labelIds,
      snippet: `snippet ${id}`,
      internalDate: '1700000000000',
      sizeEstimate: 10,
      payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: subject }], body: { data: Buffer.from(id).toString('base64url') } },
    });
  }
}

async function rows(userId: string): Promise<Array<{ gmail_id: string; is_read: boolean; subject: string | null }>> {
  const { data, error } = await supabase().from('messages').select('gmail_id, is_read, subject').eq('user_id', userId).order('gmail_id');
  if (error) throw new Error(error.message);
  return (data ?? []) as Array<{ gmail_id: string; is_read: boolean; subject: string | null }>;
}

async function userState(userId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabase().from('users').select('history_id, reauth_required, last_synced_at, watch_expiry').eq('id', userId).single();
  if (error) throw new Error(error.message);
  return data as Record<string, unknown>;
}

function deps(h: LiveHarness, fake: FakeGmail, logs: string[]): GmailWebhookDeps {
  return {
    verificationToken: h.app.config.pubsubVerificationToken,
    users: h.app.users,
    messages: h.app.messages,
    openMailbox: () => createGmailMailbox(fake.api),
    log: (message) => logs.push(message),
    now: () => new Date(),
  };
}

/** Creates a live user (the real users row) and the harness that points its Gmail at the fake. */
async function fixture(options: { historyId?: string | null; lastSyncedAt?: string | null; reauthRequired?: boolean } = {}) {
  const identity = newIdentity();
  const user = await insertUser({ email: identity.email, historyId: '100', lastSyncedAt: '2020-01-01T00:00:00.000Z', ...options });
  const h = makeLiveApp(identity);
  const fake = new FakeGmail();
  const logs: string[] = [];
  return { user, h, fake, logs, email: user.email ?? identity.email };
}

/** Polls until `condition` holds (the webhook's background work runs on a real database, so timing varies). */
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the background work to start');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('acknowledge first', () => {
  it('answers 200 while history.list is still blocked; nothing is written until the gate opens', async () => {
    const { user, h, fake, logs, email } = await fixture();
    let release: () => void = () => undefined;
    fake.historyGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.pages = [{ history: [{ id: '1', messagesAdded: [{ message: { id: 'late-1' } }] }], historyId: '150' }];
    fake.put('late-1');

    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body: push(email, '150') });
    expect(result.status).toBe(200);

    await waitFor(() => fake.historyCalls.length === 1); // the history call is in flight, held at the gate
    expect(fake.historyCalls).toHaveLength(1);
    expect(await rows(user.id)).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('100');

    release();
    await result.processing;
    expect((await rows(user.id)).map((r) => r.gmail_id)).toEqual(['late-1']);
    expect((await userState(user.id)).history_id).toBe('150');
  });

  it('processing never rejects, even when Gmail fails, and the failure is logged', async () => {
    const { h, fake, logs, email } = await fixture();
    fake.historyError = httpError(500);
    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body: push(email, '150') });
    expect(result.status).toBe(200);
    await expect(result.processing).resolves.toBeUndefined();
    expect(logs).toContain('gmail webhook processing failed');
  });
});

describe('delta fetch and storage', () => {
  it('uses the stored history_id as startHistoryId and fetches only the delta messages, in full format', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.put('new-1');
    fake.put('changed-1');
    fake.put('untouched-1');
    fake.pages = [
      {
        history: [
          { id: '101', messagesAdded: [{ message: { id: 'new-1' } }] },
          { id: '102', labelsAdded: [{ message: { id: 'changed-1' }, labelIds: ['STARRED'] }] },
        ],
        historyId: '150',
      },
    ];
    await processNotification(deps(h, fake, logs), push(email, '150'));

    expect(fake.historyCalls[0]).toMatchObject({ startHistoryId: '100' });
    expect(fake.getCalls.map((c) => c.id).sort()).toEqual(['changed-1', 'new-1']);
    expect(fake.getCalls.every((c) => c.format === 'full')).toBe(true);
    expect((await rows(user.id)).map((r) => r.gmail_id)).toEqual(['changed-1', 'new-1']);
  });

  it('a label change re-fetches the message and updates is_read in the live table', async () => {
    const { user, h, fake, logs, email } = await fixture();
    await h.app.messages.upsertMessages(user.id, [providerMessage('old-1', { labels: ['INBOX', 'UNREAD'], isRead: false })]);
    fake.put('old-1', ['INBOX']); // read in Gmail now
    fake.pages = [{ history: [{ id: '200', labelsRemoved: [{ message: { id: 'old-1' }, labelIds: ['UNREAD'] }] }], historyId: '160' }];
    await processNotification(deps(h, fake, logs), push(email, '160'));
    expect(fake.getCalls).toEqual([{ id: 'old-1', format: 'full' }]);
    expect((await rows(user.id)).find((r) => r.gmail_id === 'old-1')?.is_read).toBe(true);
  });

  it('permanently deleted messages are removed from the live table', async () => {
    const { user, h, fake, logs, email } = await fixture();
    await h.app.messages.upsertMessages(user.id, [providerMessage('gone-1'), providerMessage('stays-1')]);
    fake.pages = [{ history: [{ id: '300', messagesDeleted: [{ message: { id: 'gone-1' } }] }], historyId: '170' }];
    await processNotification(deps(h, fake, logs), push(email, '170'));
    expect((await rows(user.id)).map((r) => r.gmail_id)).toEqual(['stays-1']);
  });

  it('follows nextPageToken through a paged history and stores the messages from every page', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.put('page-a');
    fake.put('page-b');
    fake.pages = [
      { history: [{ id: '110', messagesAdded: [{ message: { id: 'page-a' } }] }], historyId: '120', next: '1' },
      { history: [{ id: '130', messagesAdded: [{ message: { id: 'page-b' } }] }], historyId: '140' },
    ];
    await processNotification(deps(h, fake, logs), push(email, '140'));
    expect(fake.historyCalls.map((c) => c.pageToken)).toEqual([undefined, '1']);
    expect((await rows(user.id)).map((r) => r.gmail_id)).toEqual(['page-a', 'page-b']);
  });

  it('history_id becomes the notification historyId when that is larger than the final page', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.pages = [{ history: [], historyId: '150' }];
    await processNotification(deps(h, fake, logs), push(email, '200'));
    expect((await userState(user.id)).history_id).toBe('200');
  });

  it("history_id becomes the final page's historyId when that is larger than the notification", async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.pages = [{ history: [], historyId: '260' }];
    await processNotification(deps(h, fake, logs), push(email, '200'));
    expect((await userState(user.id)).history_id).toBe('260');
  });

  it('history_id never moves backwards: an older notification after a newer sync is skipped', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.pages = [{ history: [], historyId: '200' }];
    await processNotification(deps(h, fake, logs), push(email, '200'));
    expect((await userState(user.id)).history_id).toBe('200');

    fake.historyCalls.length = 0;
    await processNotification(deps(h, fake, logs), push(email, '150'));
    expect(fake.historyCalls).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('200');
  });

  it('a successful sync sets last_synced_at to now', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.pages = [{ history: [], historyId: '150' }];
    const before = Date.now();
    await processNotification(deps(h, fake, logs), push(email, '150'));
    const synced = Date.parse((await userState(user.id)).last_synced_at as string);
    expect(synced).toBeGreaterThanOrEqual(before - 1000);
    expect(synced).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('a stale or duplicate notification (historyId not newer than stored) makes no Gmail call and changes nothing', async () => {
    const { user, h, fake, logs, email } = await fixture();
    for (const historyId of ['100', '90']) {
      await processNotification(deps(h, fake, logs), push(email, historyId));
    }
    expect(fake.historyCalls).toHaveLength(0);
    expect(fake.getCalls).toHaveLength(0);
    const state = await userState(user.id);
    expect(state.history_id).toBe('100');
    expect(state.last_synced_at).toBe('2020-01-01T00:00:00+00:00');
  });

  it('a notification with no new changes is a no-op for messages but still advances history_id', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.pages = [{ history: [], historyId: '150' }];
    await processNotification(deps(h, fake, logs), push(email, '150'));
    expect(fake.getCalls).toHaveLength(0);
    expect(await rows(user.id)).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('150');
  });

  it('an expired start history id (404) falls back to a fresh 50-message sync', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.historyError = httpError(404);
    fake.listIds = Array.from({ length: 60 }, (_, i) => `fresh-${String(i).padStart(2, '0')}`);
    for (const id of fake.listIds) fake.put(id);
    await processNotification(deps(h, fake, logs), push(email, '150'));
    expect(fake.historyCalls).toHaveLength(1);
    expect(await rows(user.id)).toHaveLength(50);
    expect((await userState(user.id)).history_id).toBe('900');
  });

  it('a user with no stored history_id gets a fresh 50-message sync', async () => {
    const { user, h, fake, logs, email } = await fixture({ historyId: null });
    fake.listIds = Array.from({ length: 55 }, (_, i) => `first-${String(i).padStart(2, '0')}`);
    for (const id of fake.listIds) fake.put(id);
    await processNotification(deps(h, fake, logs), push(email, '150'));
    expect(fake.historyCalls).toHaveLength(0);
    expect(await rows(user.id)).toHaveLength(50);
    expect((await userState(user.id)).history_id).toBe('900');
  });
});

describe('malformed, unknown and skipped notifications', () => {
  it('an unknown emailAddress is acknowledged with 200 and changes nothing', async () => {
    const { h, fake, logs } = await fixture();
    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body: push('nobody@vibemail.test', '150') });
    expect(result.status).toBe(200);
    await expect(result.processing).resolves.toBeUndefined();
    expect(fake.historyCalls).toHaveLength(0);
    expect(logs).toContain('push notification for an unknown account');
  });

  it.each([
    ['an empty body', {}],
    ['a message with no data', { message: {} }],
    ['data that is not base64 JSON', { message: { data: '%%%not-json%%%' } }],
    ['data with no historyId', { message: { data: b64u({ emailAddress: 'x@y.test' }) } }],
    ['data with a non-numeric historyId', { message: { data: b64u({ emailAddress: 'x@y.test', historyId: 'abc' }) } }],
    ['data with no emailAddress', { message: { data: b64u({ historyId: '150' }) } }],
  ])('%s is acknowledged with 200 and changes nothing', async (_label, body) => {
    const { user, h, fake, logs } = await fixture();
    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body });
    expect(result.status).toBe(200);
    await expect(result.processing).resolves.toBeUndefined();
    expect(fake.historyCalls).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('100');
  });

  it('an account flagged reauth_required is skipped without a Gmail call', async () => {
    const { user, h, fake, logs, email } = await fixture({ reauthRequired: true });
    fake.pages = [{ history: [], historyId: '150' }];
    await processNotification(deps(h, fake, logs), push(email, '150'));
    expect(fake.historyCalls).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('100');
  });

  it('a revoked token (401 from Gmail) sets reauth_required=true in the live users table', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.historyError = revokedError();
    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body: push(email, '150') });
    await expect(result.processing).resolves.toBeUndefined();
    const state = await userState(user.id);
    expect(state.reauth_required).toBe(true);
    expect(state.history_id).toBe('100');
  });

  it('a Gmail 429 during the delta is logged, leaves history_id alone and does not throw', async () => {
    const { user, h, fake, logs, email } = await fixture();
    fake.historyError = httpError(429, { 'retry-after': '30' });
    const result = handleGmailPush(deps(h, fake, logs), { token: h.app.config.pubsubVerificationToken, body: push(email, '150') });
    await expect(result.processing).resolves.toBeUndefined();
    expect((await userState(user.id)).history_id).toBe('100');
    expect(logs).toContain('gmail webhook processing failed');
  });

  it("the other user's rows are never touched, even when a delete names the same gmail id", async () => {
    const { user, h, fake, logs, email } = await fixture();
    const other = await insertUser({ historyId: '555', lastSyncedAt: '2020-01-01T00:00:00.000Z' });
    await h.app.messages.upsertMessages(user.id, [providerMessage('shared-1')]);
    await h.app.messages.upsertMessages(other.id, [providerMessage('shared-1'), providerMessage('other-only')]);
    fake.pages = [{ history: [{ id: '400', messagesDeleted: [{ message: { id: 'shared-1' } }] }], historyId: '180' }];

    await processNotification(deps(h, fake, logs), push(email, '180'));

    expect(await rows(user.id)).toHaveLength(0);
    expect((await rows(other.id)).map((r) => r.gmail_id)).toEqual(['other-only', 'shared-1']);
    const otherState = await userState(other.id);
    expect(otherState.history_id).toBe('555');
    expect(otherState.last_synced_at).toBe('2020-01-01T00:00:00+00:00');
  });
});

describe('POST /webhook/gmail over HTTP', () => {
  beforeEach(() => {
    background.length = 0;
  });

  it('a correct token gets 200 with an empty body, and the work runs in the background', async () => {
    const { user, h, fake, email } = await fixture();
    setAppForTests(h.app);
    h.app.openMailbox = () => ({ ...createGmailMailbox(fake.api), flushTokenWrites: async () => undefined });
    fake.put('http-1');
    fake.pages = [{ history: [{ id: '500', messagesAdded: [{ message: { id: 'http-1' } }] }], historyId: '150' }];

    const res = await request(server).post(`/webhook/gmail?token=${encodeURIComponent(h.app.config.pubsubVerificationToken)}`).send(push(email, '150'));
    expect(res.status).toBe(200);
    expect(res.text).toBe('');
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect((await rows(user.id)).map((r) => r.gmail_id)).toEqual(['http-1']);
    expect((await userState(user.id)).history_id).toBe('150');
  });

  it('a wrong or missing token gets 401 WEBHOOK_UNAUTHENTICATED and no work is done', async () => {
    const { user, h, fake, email } = await fixture();
    setAppForTests(h.app);
    h.app.openMailbox = () => ({ ...createGmailMailbox(fake.api), flushTokenWrites: async () => undefined });
    fake.pages = [{ history: [], historyId: '150' }];

    for (const url of ['/webhook/gmail?token=wrong-token', '/webhook/gmail']) {
      const res = await request(server).post(url).send(push(email, '150'));
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: { code: 'WEBHOOK_UNAUTHENTICATED' } });
    }
    await Promise.all(background);
    expect(background).toHaveLength(0);
    expect(fake.historyCalls).toHaveLength(0);
    expect((await userState(user.id)).history_id).toBe('100');
  });
});
