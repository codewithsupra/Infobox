import type { MessagesStore } from '../../src/db/messages';
import type { UserRecord } from '../../src/db/users';
import { ProviderError } from '../../src/providers/errors';
import type { GmailApi } from '../../src/providers/gmail/auth';
import type { GmailMessage } from '../../src/providers/gmail/messages';
import { createGmailMailbox } from '../../src/providers/gmail/session';
import { listGmailChanges, type GmailHistoryApi, type GmailHistoryRecord } from '../../src/providers/gmail/history';
import { maxCursor } from '../../src/sync';
import type { ProviderMessage } from '../../src/types/provider';
import { decodeNotification, handleGmailPush, processNotification, verifyToken, type GmailWebhookDeps } from '../../src/webhook/gmail';

const TOKEN = 'secret-token';
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const envelope = (data: unknown) => ({ message: { data: b64(data), messageId: '1', publishTime: 'now' }, subscription: 's' });
const push = (emailAddress: string, historyId: string) => envelope({ emailAddress, historyId });

const baseUser: UserRecord = {
  id: 'u1',
  googleId: 'g1',
  email: 'ada@example.com',
  accessTokenEncrypted: null,
  refreshTokenEncrypted: null,
  tokenExpiry: null,
  historyId: '100',
  watchExpiry: null,
  reauthRequired: false,
  lastSyncedAt: null,
};

function gmailMessage(id: string): GmailMessage {
  return {
    id,
    threadId: `t-${id}`,
    historyId: '150',
    labelIds: ['INBOX'],
    snippet: id,
    internalDate: '1700000000000',
    sizeEstimate: 10,
    payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: `subject ${id}` }], body: { data: Buffer.from(id).toString('base64url') } },
  };
}

interface Harness {
  deps: GmailWebhookDeps;
  api: GmailApi;
  historyCalls: Array<Record<string, unknown>>;
  messageGets: string[];
  rows: Map<string, ProviderMessage>;
  saved: Array<{ googleId: string; historyId: string }>;
  reauth: string[];
  logs: string[];
}

function harness(options: { user?: UserRecord | null; pages?: Array<{ history: GmailHistoryRecord[]; next?: string; historyId: string }>; failHistory?: unknown; missing?: string[] } = {}): Harness {
  const historyCalls: Array<Record<string, unknown>> = [];
  const messageGets: string[] = [];
  const rows = new Map<string, ProviderMessage>();
  const saved: Array<{ googleId: string; historyId: string }> = [];
  const reauth: string[] = [];
  const logs: string[] = [];
  const pages = options.pages ?? [{ history: [], historyId: '100' }];
  const user = options.user === undefined ? baseUser : options.user;

  const api: GmailApi = {
    users: {
      history: {
        list: (params) => {
          historyCalls.push(params);
          if (options.failHistory) return Promise.reject(options.failHistory);
          const page = pages[params.pageToken ? Number(params.pageToken) : 0];
          return Promise.resolve({ data: { history: page.history, nextPageToken: page.next ?? null, historyId: page.historyId } });
        },
      },
      messages: {
        list: () => Promise.resolve({ data: { messages: [{ id: 'fresh1' }], nextPageToken: null } }),
        send: () => Promise.reject(new Error('unused')),
        modify: () => Promise.reject(new Error('unused')),
        batchModify: () => Promise.reject(new Error('unused')),
        get: ({ id }) => {
          messageGets.push(id);
          if (options.missing?.includes(id)) return Promise.reject({ code: 404, message: 'gone' });
          return Promise.resolve({ data: gmailMessage(id) });
        },
      },
      getProfile: () => Promise.resolve({ data: { historyId: '900' } }),
      watch: () => Promise.reject(new Error('unused')),
    },
  };

  const messages: MessagesStore = {
    async upsertMessages(userId, items) {
      for (const m of items) rows.set(`${userId}:${m.id}`, m);
      return items.length;
    },
    async deleteMessages(userId, ids) {
      for (const id of ids) rows.delete(`${userId}:${id}`);
    },
  };

  const deps: GmailWebhookDeps = {
    verificationToken: TOKEN,
    users: {
      findUserByEmail: async (email) => (user && user.email?.toLowerCase() === email.toLowerCase() ? user : null),
      setReauthRequired: async (googleId) => {
        reauth.push(googleId);
      },
      saveSyncState: async (googleId, state) => {
        saved.push({ googleId, historyId: state.historyId });
      },
    },
    messages,
    openMailbox: () => createGmailMailbox(api),
    log: (message, detail) => logs.push(`${message} ${typeof detail === 'string' ? detail : ''}`.trim()),
    now: () => new Date('2024-05-05T00:00:00Z'),
  };
  return { deps, api, historyCalls, messageGets, rows, saved, reauth, logs };
}

const added = (...ids: string[]): GmailHistoryRecord => ({ id: '1', messagesAdded: ids.map((id) => ({ message: { id } })) });

describe('Pub/Sub webhook (unit 4)', () => {
  describe('envelope decoding and auth', () => {
    it('decodes emailAddress and historyId from base64 data (string or numeric historyId)', () => {
      expect(decodeNotification(push('a@b.com', '123'))).toEqual({ emailAddress: 'a@b.com', historyId: '123' });
      expect(decodeNotification(envelope({ emailAddress: 'a@b.com', historyId: 456 })).historyId).toBe('456');
      const urlSafe = { message: { data: Buffer.from(JSON.stringify({ emailAddress: 'a@b.com', historyId: '9' })).toString('base64url') } };
      expect(decodeNotification(urlSafe).historyId).toBe('9');
    });

    it.each([
      ['no body', null],
      ['no data', { message: {} }],
      ['not base64 json', { message: { data: '%%%' } }],
      ['no emailAddress', envelope({ historyId: '1' })],
      ['bad historyId', envelope({ emailAddress: 'a@b.com', historyId: 'abc' })],
    ])('rejects a malformed envelope: %s', (_name, body) => {
      expect(() => decodeNotification(body)).toThrow();
    });

    it('compares the verification token; an unset expected token rejects everything', () => {
      expect(verifyToken(TOKEN, TOKEN)).toBe(true);
      expect(verifyToken('nope', TOKEN)).toBe(false);
      expect(verifyToken(null, TOKEN)).toBe(false);
      expect(verifyToken('', '')).toBe(false);
    });

    it('answers 401 for a bad token and does no work', async () => {
      const h = harness();
      const result = handleGmailPush(h.deps, { token: 'wrong', body: push('ada@example.com', '200') });
      expect(result.status).toBe(401);
      await result.processing;
      expect(h.historyCalls).toHaveLength(0);
    });
  });

  describe('acknowledgement', () => {
    it('returns 200 before any processing finishes', async () => {
      const h = harness({ pages: [{ history: [added('m1')], historyId: '200' }] });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow = h.api.users.history.list;
      h.api.users.history.list = async (params) => {
        await gate;
        return slow(params);
      };

      const result = handleGmailPush(h.deps, { token: TOKEN, body: push('ada@example.com', '200') });
      expect(result.status).toBe(200); // decided synchronously, while history.list is still pending
      expect(h.rows.size).toBe(0);
      release();
      await result.processing;
      expect(h.rows.size).toBe(1);
    });

    it('still answers 200 for malformed or unknown notifications, and never rejects', async () => {
      for (const body of [null, { message: { data: '%%%' } }, push('nobody@example.com', '5')]) {
        const h = harness();
        const result = handleGmailPush(h.deps, { token: TOKEN, body });
        expect(result.status).toBe(200);
        await expect(result.processing).resolves.toBeUndefined();
        expect(h.historyCalls).toHaveLength(0);
        expect(h.logs.length).toBeGreaterThan(0);
      }
    });

    it('logs a processing failure instead of rejecting', async () => {
      const h = harness({ failHistory: { code: 503, message: 'down' } });
      const result = handleGmailPush(h.deps, { token: TOKEN, body: push('ada@example.com', '200') });
      await expect(result.processing).resolves.toBeUndefined();
      expect(h.logs.join(' ')).toContain('processing failed');
      expect(h.saved).toHaveLength(0); // cursor not advanced, so the next notification retries this delta
    });
  });

  describe('delta sync', () => {
    it('calls history.list with the stored history_id as startHistoryId and fetches only the delta in FULL', async () => {
      const h = harness({ pages: [{ history: [added('m1', 'm2'), { id: '2', labelsAdded: [{ message: { id: 'old' }, labelIds: ['STARRED'] }] }], historyId: '210' }] });
      await processNotification(h.deps, push('ada@example.com', '205'));
      expect(h.historyCalls[0]).toMatchObject({ userId: 'me', startHistoryId: '100' });
      expect([...h.messageGets].sort()).toEqual(['m1', 'm2', 'old']);
      expect([...h.rows.keys()].sort()).toEqual(['u1:m1', 'u1:m2', 'u1:old']);
      expect(h.rows.get('u1:m1')?.subject).toBe('subject m1');
    });

    it('follows nextPageToken until absent and stores the cursor', async () => {
      const h = harness({
        pages: [
          { history: [added('a')], next: '1', historyId: '300' },
          { history: [added('b')], historyId: '310' },
        ],
      });
      await processNotification(h.deps, push('ada@example.com', '305'));
      expect(h.historyCalls.map((c) => c.pageToken)).toEqual([undefined, '1']);
      expect(h.historyCalls.every((c) => c.startHistoryId === '100')).toBe(true);
      expect(h.rows.size).toBe(2);
      expect(h.saved).toEqual([{ googleId: 'g1', historyId: '310' }]);
    });

    it("updates history_id to the notification's historyId (never backwards)", async () => {
      const ahead = harness({ pages: [{ history: [], historyId: '200' }] });
      await processNotification(ahead.deps, push('ada@example.com', '250'));
      expect(ahead.saved).toEqual([{ googleId: 'g1', historyId: '250' }]);
      const behind = harness({ pages: [{ history: [], historyId: '300' }] });
      await processNotification(behind.deps, push('ada@example.com', '250'));
      expect(behind.saved).toEqual([{ googleId: 'g1', historyId: '300' }]);
    });

    it('removes permanently deleted messages and does not refetch them', async () => {
      const h = harness({
        pages: [{ history: [added('gone', 'kept'), { id: '2', messagesDeleted: [{ message: { id: 'gone' } }] }], historyId: '200' }],
      });
      h.rows.set('u1:gone', {} as ProviderMessage);
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect(h.rows.has('u1:gone')).toBe(false);
      expect(h.rows.has('u1:kept')).toBe(true);
      expect(h.messageGets).toEqual(['kept']);
    });

    it('skips a message that vanished between the history call and the fetch', async () => {
      const h = harness({ pages: [{ history: [added('a', 'b')], historyId: '200' }], missing: ['b'] });
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect([...h.rows.keys()]).toEqual(['u1:a']);
      expect(h.saved).toHaveLength(1);
    });

    it('is idempotent: the same notification twice leaves one copy', async () => {
      const h = harness({ pages: [{ history: [added('m1')], historyId: '200' }] });
      await processNotification(h.deps, push('ada@example.com', '200'));
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect(h.rows.size).toBe(1);
    });

    it('treats a notification with no new changes as a no-op, and skips a stale one without calling Gmail', async () => {
      const empty = harness();
      await processNotification(empty.deps, push('ada@example.com', '101'));
      expect(empty.rows.size).toBe(0);
      expect(empty.historyCalls).toHaveLength(1);
      const stale = harness();
      await processNotification(stale.deps, push('ada@example.com', '100'));
      await processNotification(stale.deps, push('ada@example.com', '50'));
      expect(stale.historyCalls).toHaveLength(0);
    });

    it('matches the account address case-insensitively', async () => {
      const h = harness({ pages: [{ history: [added('m1')], historyId: '200' }] });
      await processNotification(h.deps, push('ADA@Example.com', '200'));
      expect(h.rows.size).toBe(1);
    });

    it('falls back to a fresh sync when the stored history id has expired (404)', async () => {
      const h = harness({ failHistory: { code: 404, message: 'Requested entity was not found.' } });
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect(h.rows.has('u1:fresh1')).toBe(true);
      expect(h.saved).toEqual([{ googleId: 'g1', historyId: '900' }]);
    });

    it('runs a fresh sync for an account that has no stored history_id yet', async () => {
      const h = harness({ user: { ...baseUser, historyId: null } });
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect(h.historyCalls).toHaveLength(0);
      expect(h.rows.has('u1:fresh1')).toBe(true);
    });
  });

  describe('account state', () => {
    it('skips an account flagged reauth_required', async () => {
      const h = harness({ user: { ...baseUser, reauthRequired: true } });
      await processNotification(h.deps, push('ada@example.com', '200'));
      expect(h.historyCalls).toHaveLength(0);
    });

    it('flags the account when Gmail reports the token revoked', async () => {
      const h = harness({ failHistory: { code: 401, message: 'invalid_grant' } });
      await expect(processNotification(h.deps, push('ada@example.com', '200'))).rejects.toMatchObject({ kind: 'token_revoked' });
      expect(h.reauth).toEqual(['g1']);
    });
  });

  describe('history reader', () => {
    const api = (pages: GmailHistoryRecord[][]): GmailHistoryApi => ({
      users: { history: { list: async (p) => ({ data: { history: pages[p.pageToken ? Number(p.pageToken) : 0], nextPageToken: p.pageToken === undefined && pages.length > 1 ? '1' : null, historyId: '77' } }) } },
    });

    it('classifies added, changed and deleted; deleted wins; added is not also changed', async () => {
      const changes = await listGmailChanges(
        api([[added('a', 'b'), { id: '2', labelsRemoved: [{ message: { id: 'a' } }, { message: { id: 'c' } }] }, { id: '3', messagesDeleted: [{ message: { id: 'b' } }] }]]),
        '1',
      );
      expect(changes.added).toEqual(['a']);
      expect(changes.changed).toEqual(['c']);
      expect(changes.deleted).toEqual(['b']);
      expect(changes.nextSyncCursor).toBe('77');
    });

    it('maps 404 to cursor_expired and other failures to their kind', async () => {
      const failing = (error: unknown): GmailHistoryApi => ({ users: { history: { list: () => Promise.reject(error) } } });
      await expect(listGmailChanges(failing({ code: 404 }), '1')).rejects.toMatchObject({ kind: 'cursor_expired' });
      await expect(listGmailChanges(failing({ code: 429 }), '1')).rejects.toBeInstanceOf(ProviderError);
      await expect(listGmailChanges(failing({ code: 429 }), '1')).rejects.toMatchObject({ kind: 'rate_limited' });
    });
  });

  it('maxCursor compares large numeric cursors exactly', () => {
    expect(maxCursor('9007199254740993', '9007199254740992')).toBe('9007199254740993');
    expect(maxCursor('5', '12')).toBe('12');
  });
});
