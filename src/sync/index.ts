import type { MessagesStore } from '../db/messages';
import type { UsersStore } from '../db/users';
import type { AccountSession } from '../types/provider';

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
