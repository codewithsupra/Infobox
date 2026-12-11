import type { MessagesStore } from '../db/messages';
import type { UsersStore } from '../db/users';
import { ProviderError } from '../providers/errors';
import type { AccountSession, ProviderMessage } from '../types/provider';

/** The initial sync fetches this many of the most recent messages. */
export const INITIAL_SYNC_LIMIT = 50;

export interface SyncUser {
  /** users.id; messages are stored under it. */
  id: string;
  googleId: string;
}

export interface InitialSyncDeps {
  mailbox: Pick<AccountSession, 'listMessages' | 'getSyncCursor'>;
  messages: MessagesStore;
  users: Pick<UsersStore, 'saveSyncState'>;
  now?: () => Date;
}

export interface InitialSyncOptions {
  /** Defaults to INITIAL_SYNC_LIMIT. */
  limit?: number;
  /** Restrict to one label or folder; the caller passes the provider's identifier (Gmail: INBOX). */
  label?: string;
}

export interface InitialSyncResult {
  synced: number;
  /** The change cursor stored for resuming with listChanges. */
  syncCursor: string;
}

/**
 * Fetches up to `limit` of the most recent messages page by page, upserts each, then stores the change cursor.
 * The cursor is read BEFORE listing, so anything that changes while the sync runs is reported by the next
 * incremental sync (re-delivery is harmless: upserts are idempotent). The sync state is only saved after
 * every page succeeds; a failure part-way leaves the upserted messages in place and can simply be re-run.
 */
export async function runInitialSync(
  deps: InitialSyncDeps,
  user: SyncUser,
  options: InitialSyncOptions = {},
): Promise<InitialSyncResult> {
  const limit = options.limit ?? INITIAL_SYNC_LIMIT;
  const syncCursor = await deps.mailbox.getSyncCursor();

  let synced = 0;
  let cursor: string | undefined;
  while (synced < limit) {
    const page = await deps.mailbox.listMessages({
      limit: limit - synced,
      ...(cursor ? { cursor } : {}),
      ...(options.label ? { label: options.label } : {}),
    });
    const batch = page.items.slice(0, limit - synced);
    if (batch.length > 0) {
      synced += await deps.messages.upsertMessages(user.id, batch);
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  await deps.users.saveSyncState(user.googleId, {
    historyId: syncCursor,
    syncedAt: (deps.now ?? (() => new Date()))().toISOString(),
  });
  return { synced, syncCursor };
}

export interface IncrementalSyncDeps {
  mailbox: Pick<AccountSession, 'listChanges' | 'getMessage' | 'listMessages' | 'getSyncCursor'>;
  messages: MessagesStore;
  users: Pick<UsersStore, 'saveSyncState'>;
  now?: () => Date;
  /** Label for the fresh-sync fallback (Gmail: INBOX). */
  fallbackLabel?: string;
}

export interface IncrementalSyncResult {
  /** Messages written (new or modified). */
  upserted: number;
  deleted: number;
  /** True when the stored cursor had expired and a fresh sync ran instead. */
  fullResync: boolean;
  syncCursor: string;
}

const FETCH_CONCURRENCY = 10;

/** The larger of two numeric cursors; a cursor must never move backwards. Non-numeric values: `b` wins. */
export function maxCursor(a: string, b: string): string {
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return b;
  return BigInt(a) >= BigInt(b) ? a : b;
}

/**
 * Applies only the delta since `sinceCursor`: fetches each added or changed message in full and upserts it,
 * removes permanently deleted ones, then stores the new cursor. `notifiedCursor` (the cursor carried by the
 * push notification) is stored if it is ahead of what the provider reported. Everything is idempotent, so a
 * redelivered notification repeats harmless writes. An expired cursor falls back to a fresh 50-message sync.
 */
export async function runIncrementalSync(
  deps: IncrementalSyncDeps,
  user: SyncUser,
  sinceCursor: string,
  notifiedCursor?: string,
): Promise<IncrementalSyncResult> {
  let changes;
  try {
    changes = await deps.mailbox.listChanges(sinceCursor);
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'cursor_expired') {
      const full = await runInitialSync(
        { mailbox: deps.mailbox, messages: deps.messages, users: deps.users, now: deps.now },
        user,
        deps.fallbackLabel ? { label: deps.fallbackLabel } : {},
      );
      return { upserted: full.synced, deleted: 0, fullResync: true, syncCursor: full.syncCursor };
    }
    throw err;
  }

  const ids = [...changes.added, ...changes.changed].filter((id) => !changes.deleted.includes(id));
  const fetched: ProviderMessage[] = [];
  for (let i = 0; i < ids.length; i += FETCH_CONCURRENCY) {
    const batch = await Promise.all(
      ids.slice(i, i + FETCH_CONCURRENCY).map(async (id) => {
        try {
          return await deps.mailbox.getMessage(id);
        } catch (err) {
          // Removed between the history call and the fetch: the next delta reports it as deleted.
          if (err instanceof ProviderError && err.kind === 'not_found') return null;
          throw err;
        }
      }),
    );
    for (const message of batch) if (message) fetched.push(message);
  }

  const upserted = fetched.length > 0 ? await deps.messages.upsertMessages(user.id, fetched) : 0;
  if (changes.deleted.length > 0) await deps.messages.deleteMessages(user.id, changes.deleted);

  const syncCursor = notifiedCursor ? maxCursor(changes.nextSyncCursor, notifiedCursor) : changes.nextSyncCursor;
  await deps.users.saveSyncState(user.googleId, {
    historyId: syncCursor,
    syncedAt: (deps.now ?? (() => new Date()))().toISOString(),
  });
  return { upserted, deleted: changes.deleted.length, fullResync: false, syncCursor };
}
