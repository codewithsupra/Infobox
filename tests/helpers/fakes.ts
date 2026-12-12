import type { App } from '../../src/app';
import { toMessageRow, type ListFilter, type MessageReader, type MessageRow, type MessagesStore } from '../../src/db/messages';
import type { UserRecord, UsersStore } from '../../src/db/users';
import { ProviderError } from '../../src/providers/errors';
import type { OpenedMailbox } from '../../src/providers/gmail/session';
import type { ChangeSet, ProviderMessage, ReadStateResult, SendInput } from '../../src/types/provider';

export const SECRET = 'test-jwt-secret';
export const FRONTEND = 'https://app.example.com';

export function providerMessage(id: string, overrides: Partial<ProviderMessage> = {}): ProviderMessage {
  return {
    id,
    threadId: `t-${id}`,
    syncCursor: '10',
    from: { name: 'Ada', email: 'ada@example.com' },
    to: [{ name: null, email: 'me@example.com' }],
    cc: [],
    bcc: [],
    subject: `subject ${id}`,
    date: '2024-01-01T00:00:00.000Z',
    messageIdHeader: `<${id}@mail>`,
    inReplyTo: null,
    text: `body ${id}`,
    html: null,
    snippet: `snippet ${id}`,
    labels: ['INBOX', 'UNREAD'],
    isRead: false,
    isStarred: false,
    receivedAt: '2024-01-01T00:00:00.000Z',
    sizeBytes: 100,
    ...overrides,
  };
}

export function makeUser(overrides: Partial<UserRecord> = {}): UserRecord {
  return {
    id: 'u1',
    googleId: 'g1',
    email: 'me@example.com',
    accessTokenEncrypted: null,
    refreshTokenEncrypted: null,
    tokenExpiry: null,
    historyId: '100',
    watchExpiry: null,
    reauthRequired: false,
    lastSyncedAt: null,
    ...overrides,
  };
}

export class FakeUsers implements UsersStore {
  readonly rows = new Map<string, UserRecord>();
  readonly syncStates: Array<{ googleId: string; historyId: string }> = [];
  constructor(users: UserRecord[]) {
    for (const u of users) this.rows.set(u.id, u);
  }
  private unused(): never {
    throw new Error('not used in route tests');
  }
  upsertUser = (): Promise<UserRecord> => this.unused();
  updateUserTokens = (): Promise<void> => this.unused();
  saveWatch = (): Promise<void> => this.unused();
  readonly watchExpiryWrites: Array<{ googleId: string; watchExpiry: string }> = [];
  async saveWatchExpiry(googleId: string, watchExpiry: string): Promise<void> {
    this.watchExpiryWrites.push({ googleId, watchExpiry });
    for (const [id, u] of this.rows) if (u.googleId === googleId) this.rows.set(id, { ...u, watchExpiry });
  }
  async listUsersNeedingWatchRenewal(before: string): Promise<UserRecord[]> {
    return [...this.rows.values()].filter((u) => !u.reauthRequired && (u.watchExpiry === null || u.watchExpiry < before));
  }
  async listUsersNeedingSync(before: string): Promise<UserRecord[]> {
    return [...this.rows.values()].filter((u) => !u.reauthRequired && (u.lastSyncedAt === null || u.lastSyncedAt < before));
  }
  getUserTokens = async (googleId: string): Promise<UserRecord | null> => [...this.rows.values()].find((u) => u.googleId === googleId) ?? null;
  findUserByEmail = async (email: string): Promise<UserRecord | null> => [...this.rows.values()].find((u) => u.email === email) ?? null;
  findUserById = async (id: string): Promise<UserRecord | null> => this.rows.get(id) ?? null;
  async saveSyncState(googleId: string, state: { historyId: string; syncedAt: string }): Promise<void> {
    this.syncStates.push({ googleId, historyId: state.historyId });
    for (const [id, u] of this.rows) if (u.googleId === googleId) this.rows.set(id, { ...u, historyId: state.historyId, lastSyncedAt: state.syncedAt });
  }
  async setReauthRequired(googleId: string, required: boolean): Promise<void> {
    for (const [id, u] of this.rows) if (u.googleId === googleId) this.rows.set(id, { ...u, reauthRequired: required });
  }
}

/** In-memory messages store with the same ordering, keyset and filter semantics as the Supabase one. */
export class FakeMessages implements MessagesStore, MessageReader {
  readonly rows = new Map<string, MessageRow>();
  private key = (userId: string, id: string): string => `${userId}:${id}`;

  async upsertMessages(userId: string, messages: ProviderMessage[]): Promise<number> {
    for (const m of messages) this.rows.set(this.key(userId, m.id), toMessageRow(userId, m));
    return messages.length;
  }
  async deleteMessages(userId: string, ids: string[]): Promise<void> {
    for (const id of ids) this.rows.delete(this.key(userId, id));
  }
  async listMessages(userId: string, filter: ListFilter): Promise<MessageRow[]> {
    return [...this.rows.values()]
      .filter((r) => r.user_id === userId)
      .filter((r) => filter.label === undefined || r.label_ids.includes(filter.label))
      .filter((r) => filter.unread === undefined || r.is_read === !filter.unread)
      .sort((a, b) => (a.internal_date === b.internal_date ? (a.gmail_id < b.gmail_id ? 1 : -1) : a.internal_date < b.internal_date ? 1 : -1))
      .filter((r) => {
        if (!filter.after) return true;
        return r.internal_date < filter.after.internalDate || (r.internal_date === filter.after.internalDate && r.gmail_id < filter.after.id);
      })
      .slice(0, filter.limit);
  }
  async getMessageRow(userId: string, id: string): Promise<MessageRow | null> {
    return this.rows.get(this.key(userId, id)) ?? null;
  }
  async updateLabels(userId: string, id: string, labels: string[]): Promise<MessageRow | null> {
    const row = this.rows.get(this.key(userId, id));
    if (!row) return null;
    const next = { ...row, label_ids: labels, is_read: !labels.includes('UNREAD'), is_starred: labels.includes('STARRED') };
    this.rows.set(this.key(userId, id), next);
    return next;
  }
}

export interface FakeMailboxState {
  inbox: ProviderMessage[];
  failWith?: ProviderError;
  calls: string[];
  sent: SendInput[];
  flushes: number;
  /** Per-account failures for watchChanges, keyed by googleId. */
  watchFailures?: Record<string, ProviderError>;
  /** Opened mailboxes, in order, by googleId. */
  opened?: string[];
  watchExpiresAt?: string;
}

export function makeMailbox(state: FakeMailboxState, user?: UserRecord): OpenedMailbox {
  const guard = (name: string): void => {
    state.calls.push(name);
    if (state.failWith) throw state.failWith;
  };
  return {
    async listMessages(query) {
      guard('listMessages');
      const start = query.cursor ? Number(query.cursor) : 0;
      const items = state.inbox.slice(start, start + query.limit);
      const end = start + items.length;
      return { items, nextCursor: end < state.inbox.length ? String(end) : null };
    },
    async getMessage(id) {
      guard('getMessage');
      const found = state.inbox.find((m) => m.id === id);
      if (!found) throw new ProviderError('not_found', 'gone');
      return found;
    },
    async getSyncCursor() {
      guard('getSyncCursor');
      return '500';
    },
    async listChanges(): Promise<ChangeSet> {
      guard('listChanges');
      return { added: [], changed: [], deleted: [], nextSyncCursor: '600' };
    },
    async sendMessage(input) {
      guard('sendMessage');
      state.sent.push(input);
      return providerMessage('sent1', { labels: ['SENT'], isRead: true, to: input.to.map((email) => ({ name: null, email })), subject: input.subject, text: input.text ?? null });
    },
    async setReadState(ids: string[], read: boolean): Promise<ReadStateResult[]> {
      guard('setReadState');
      return ids.map((id) => ({ id, labels: read ? ['INBOX'] : ['INBOX', 'UNREAD'], isRead: read }));
    },
    async watchChanges() {
      state.calls.push('watchChanges');
      const failure = user ? state.watchFailures?.[user.googleId] : undefined;
      if (failure) throw failure;
      return { expiresAt: state.watchExpiresAt ?? '2024-05-12T00:00:00.000Z', syncCursor: '99999' };
    },
    async flushTokenWrites() {
      state.flushes += 1;
    },
  };
}

export interface Harness {
  app: App;
  users: FakeUsers;
  messages: FakeMessages;
  mailbox: FakeMailboxState;
  logs: string[];
  now: { value: Date };
}

export function makeHarness(options: { users?: UserRecord[]; completeCallback?: App['oauth']['completeCallback'] } = {}): Harness {
  const users = new FakeUsers(options.users ?? [makeUser({ lastSyncedAt: '2024-05-05T00:00:00.000Z' })]);
  const messages = new FakeMessages();
  const mailbox: FakeMailboxState = { inbox: [], calls: [], sent: [], flushes: 0 };
  const now = { value: new Date('2024-05-05T00:00:30.000Z') }; // 30 s after the default lastSyncedAt: fresh
  const logs: string[] = [];
  const app: App = {
    config: {
      jwtSecret: SECRET,
      frontendUrl: FRONTEND,
      pubsubVerificationToken: 'hook-token',
      pubsubTopic: 'projects/p/topics/t',
      cronSecret: 'cron-secret',
      google: { clientId: 'cid', clientSecret: 'cs', redirectUri: 'http://localhost/cb' },
    },
    users,
    messages,
    oauth: {
      authorizationUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&access_type=offline`,
      completeCallback: options.completeCallback ?? (async () => ({ user: [...users.rows.values()][0] })),
    },
    openMailbox: (user) => {
      (mailbox.opened ??= []).push(user.googleId);
      return makeMailbox(mailbox, user);
    },
    now: () => now.value,
    log: (message, detail) => logs.push(`${message} ${typeof detail === 'string' ? detail : ''}`.trim()),
  };
  return { app, users, messages, mailbox, logs, now };
}
