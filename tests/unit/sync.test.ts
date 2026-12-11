import type { MessagesStore } from '../../src/db/messages';
import { INITIAL_SYNC_LIMIT, runInitialSync } from '../../src/sync';
import type { ListMessagesQuery, Page, ProviderMessage } from '../../src/types/provider';

function message(id: string): ProviderMessage {
  return {
    id,
    threadId: `t-${id}`,
    syncCursor: '1',
    from: null,
    to: [],
    cc: [],
    bcc: [],
    subject: null,
    date: null,
    messageIdHeader: null,
    inReplyTo: null,
    text: null,
    html: null,
    snippet: '',
    labels: ['INBOX'],
    isRead: true,
    isStarred: false,
    receivedAt: '2024-01-01T00:00:00.000Z',
    sizeBytes: 1,
  };
}

class MemoryMessages implements MessagesStore {
  readonly rows = new Map<string, ProviderMessage>();
  async upsertMessages(userId: string, messages: ProviderMessage[]): Promise<number> {
    for (const m of messages) this.rows.set(`${userId}:${m.id}`, m);
    return messages.length;
  }
  async deleteMessages(userId: string, ids: string[]): Promise<void> {
    for (const id of ids) this.rows.delete(`${userId}:${id}`);
  }
}

function mailbox(total: number, pageSize: number, events: string[] = []) {
  const queries: ListMessagesQuery[] = [];
  return {
    queries,
    getSyncCursor: async (): Promise<string> => {
      events.push('cursor');
      return 'H42';
    },
    listMessages: async (query: ListMessagesQuery): Promise<Page<ProviderMessage>> => {
      events.push('list');
      queries.push(query);
      const start = query.cursor ? Number(query.cursor) : 0;
      const size = Math.min(pageSize, query.limit, total - start);
      const items = Array.from({ length: size }, (_, i) => message(`m${start + i}`));
      const end = start + size;
      return { items, nextCursor: end < total ? String(end) : null };
    },
  };
}

function users() {
  const saved: Array<{ googleId: string; historyId: string; syncedAt: string }> = [];
  return {
    saved,
    saveSyncState: async (googleId: string, state: { historyId: string; syncedAt: string }): Promise<void> => {
      saved.push({ googleId, ...state });
    },
  };
}

const user = { id: 'u1', googleId: 'g1' };
const now = () => new Date('2024-05-05T00:00:00Z');

describe('initial sync (unit 3)', () => {
  it('stops at 50 messages even when more exist, paging with the cursor', async () => {
    const box = mailbox(200, 20);
    const store = new MemoryMessages();
    const result = await runInitialSync({ mailbox: box, messages: store, users: users(), now }, user, { label: 'INBOX' });
    expect(INITIAL_SYNC_LIMIT).toBe(50);
    expect(result.synced).toBe(50);
    expect(store.rows.size).toBe(50);
    expect(box.queries.map((q) => q.limit)).toEqual([50, 30, 10]);
    expect(box.queries.every((q) => q.label === 'INBOX')).toBe(true);
    expect(box.queries[1].cursor).toBe('20');
  });

  it('syncs everything when the mailbox has fewer than 50 and stores the cursor and time', async () => {
    const u = users();
    const result = await runInitialSync({ mailbox: mailbox(7, 20), messages: new MemoryMessages(), users: u, now }, user);
    expect(result).toEqual({ synced: 7, syncCursor: 'H42' });
    expect(u.saved).toEqual([{ googleId: 'g1', historyId: 'H42', syncedAt: '2024-05-05T00:00:00.000Z' }]);
  });

  it('reads the cursor before listing so concurrent changes are not lost', async () => {
    const events: string[] = [];
    await runInitialSync({ mailbox: mailbox(3, 20, events), messages: new MemoryMessages(), users: users(), now }, user);
    expect(events[0]).toBe('cursor');
  });

  it('is idempotent: running twice stores each message once', async () => {
    const store = new MemoryMessages();
    const deps = { mailbox: mailbox(5, 20), messages: store, users: users(), now };
    await runInitialSync(deps, user);
    await runInitialSync(deps, user);
    expect(store.rows.size).toBe(5);
  });

  it('does not save sync state when a page fails', async () => {
    const u = users();
    const box = mailbox(100, 20);
    let calls = 0;
    const failing = {
      ...box,
      listMessages: async (q: ListMessagesQuery) => {
        calls += 1;
        if (calls === 2) throw new Error('boom');
        return box.listMessages(q);
      },
    };
    await expect(runInitialSync({ mailbox: failing, messages: new MemoryMessages(), users: u, now }, user)).rejects.toThrow('boom');
    expect(u.saved).toEqual([]);
  });

  it('handles an empty mailbox', async () => {
    const u = users();
    const result = await runInitialSync({ mailbox: mailbox(0, 20), messages: new MemoryMessages(), users: u, now }, user);
    expect(result.synced).toBe(0);
    expect(u.saved).toHaveLength(1);
  });
});
