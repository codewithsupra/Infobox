// CONTRACT.md A7 / §4.7: the daily fallback sync for accounts with no sync in the last 24 hours.
import { STALE_SYNC_AFTER_MS, syncStaleAccounts } from '../../src/cron/staleSync';
import { ProviderError } from '../../src/providers/errors';
import type { OpenedMailbox } from '../../src/providers/gmail/session';
import { makeHarness, makeMailbox, makeUser, providerMessage, type Harness } from '../helpers/fakes';

const NOW = new Date('2024-05-05T06:00:00.000Z');
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3600_000).toISOString();
let h: Harness;

type MailboxFor = (user: Parameters<typeof makeMailbox>[1]) => OpenedMailbox;

function deps(mailboxFor?: MailboxFor) {
  return {
    users: h.users,
    messages: h.messages,
    openMailbox: (user: Parameters<typeof makeMailbox>[1]) => {
      (h.mailbox.opened ??= []).push((user as { googleId: string }).googleId);
      return mailboxFor ? mailboxFor(user) : makeMailbox(h.mailbox, user);
    },
    now: () => NOW,
    log: (message: string) => h.logs.push(message),
  };
}

function add(n: string, overrides: Parameters<typeof makeUser>[0] = {}): void {
  const u = makeUser({ id: `u${n}`, googleId: `g${n}`, email: `${n}@example.com`, ...overrides });
  h.users.rows.set(u.id, u);
}

beforeEach(() => {
  h = makeHarness({ users: [] });
});

describe('syncStaleAccounts', () => {
  it('syncs only accounts last synced over 24 hours ago (or never), skipping recent and reauth_required ones', async () => {
    add('never', { lastSyncedAt: null });
    add('old', { lastSyncedAt: ago(30) });
    add('edge', { lastSyncedAt: new Date(NOW.getTime() - STALE_SYNC_AFTER_MS - 1000).toISOString() });
    add('fresh', { lastSyncedAt: ago(2) });
    add('justInside', { lastSyncedAt: new Date(NOW.getTime() - STALE_SYNC_AFTER_MS + 1000).toISOString() });
    add('flagged', { lastSyncedAt: ago(100), reauthRequired: true });
    const summary = await syncStaleAccounts(deps());
    expect(summary).toEqual({ staleAccounts: 3, staleSynced: 3, reauthRequired: 0, staleFailed: 0 });
    expect([...(h.mailbox.opened ?? [])].sort()).toEqual(['gedge', 'gnever', 'gold']);
  });

  it('applies the history delta from the stored history_id and records the new cursor and last_synced_at', async () => {
    add('a', { historyId: '100', lastSyncedAt: ago(48) });
    await syncStaleAccounts(deps());
    expect(h.mailbox.calls).toContain('listChanges');
    expect(h.mailbox.calls).not.toContain('listMessages');
    expect(h.users.rows.get('ua')).toMatchObject({ historyId: '600', lastSyncedAt: NOW.toISOString() });
  });

  it('fetches and stores added messages from the delta, and removes deleted ones', async () => {
    add('a', { historyId: '100', lastSyncedAt: ago(48) });
    h.mailbox.inbox = [providerMessage('new-1')];
    await h.messages.upsertMessages('ua', [providerMessage('old-1')]);
    const base = (user: Parameters<typeof makeMailbox>[1]) => makeMailbox(h.mailbox, user);
    await syncStaleAccounts(
      deps((user) => ({ ...base(user), listChanges: async () => ({ added: ['new-1'], changed: [], deleted: ['old-1'], nextSyncCursor: '700' }) })),
    );
    expect(h.users.rows.get('ua')?.historyId).toBe('700');
    expect([...h.messages.rows.keys()].sort()).toEqual(['ua:new-1']);
  });

  it('an account with no stored history_id gets the 50-message initial sync', async () => {
    add('a', { historyId: null, lastSyncedAt: null });
    await syncStaleAccounts(deps());
    expect(h.mailbox.calls).toEqual(expect.arrayContaining(['getSyncCursor', 'listMessages']));
    expect(h.mailbox.calls).not.toContain('listChanges');
    expect(h.users.rows.get('ua')?.historyId).toBe('500');
  });

  it('an expired history cursor falls back to a fresh sync instead of failing', async () => {
    add('a', { historyId: '1', lastSyncedAt: ago(72) });
    const base = (user: Parameters<typeof makeMailbox>[1]) => makeMailbox(h.mailbox, user);
    const summary = await syncStaleAccounts(
      deps((user) => ({
        ...base(user),
        listChanges: async () => {
          throw new ProviderError('cursor_expired', 'history too old');
        },
      })),
    );
    expect(summary).toMatchObject({ staleSynced: 1, staleFailed: 0 });
    expect(h.mailbox.calls).toContain('listMessages');
    expect(h.users.rows.get('ua')?.historyId).toBe('500');
  });

  it('a revoked token flags that account and the run continues; other failures are counted and do not stop it', async () => {
    add('a', { lastSyncedAt: ago(48) });
    add('b', { lastSyncedAt: ago(48) });
    add('c', { lastSyncedAt: ago(48) });
    const base = (user: Parameters<typeof makeMailbox>[1]) => makeMailbox(h.mailbox, user);
    const summary = await syncStaleAccounts(
      deps((user) => {
        const id = (user as { googleId: string }).googleId;
        return {
          ...base(user),
          listChanges: async () => {
            if (id === 'ga') throw new ProviderError('token_revoked', 'revoked');
            if (id === 'gb') throw new ProviderError('upstream', 'Google 500');
            return { added: [], changed: [], deleted: [], nextSyncCursor: '600' };
          },
        };
      }),
    );
    expect(summary).toEqual({ staleAccounts: 3, staleSynced: 1, reauthRequired: 1, staleFailed: 1 });
    expect(h.users.rows.get('ua')?.reauthRequired).toBe(true);
    expect(h.users.rows.get('ub')?.reauthRequired).toBe(false);
    expect(h.users.rows.get('uc')?.historyId).toBe('600');
  });

  it('flushes token writes for every account it opened, including failing ones', async () => {
    add('a', { lastSyncedAt: ago(48) });
    add('b', { lastSyncedAt: ago(48) });
    const flushed: string[] = [];
    const base = (user: Parameters<typeof makeMailbox>[1]) => makeMailbox(h.mailbox, user);
    await syncStaleAccounts(
      deps((user) => ({
        ...base(user),
        listChanges: async () => {
          throw new ProviderError('upstream', 'boom');
        },
        flushTokenWrites: async () => {
          flushed.push((user as { googleId: string }).googleId);
        },
      })),
    );
    expect(flushed).toEqual(['ga', 'gb']);
  });

  it('does nothing, and calls Gmail never, when no account is stale', async () => {
    add('a', { lastSyncedAt: ago(1) });
    expect(await syncStaleAccounts(deps())).toEqual({ staleAccounts: 0, staleSynced: 0, reauthRequired: 0, staleFailed: 0 });
    expect(h.mailbox.calls).toEqual([]);
  });
});
