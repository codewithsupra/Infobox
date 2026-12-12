import type { MessagesStore } from '../db/messages';
import type { UserRecord, UsersStore } from '../db/users';
import { ProviderError } from '../providers/errors';
import type { OpenedMailbox } from '../providers/gmail/session';
import { runIncrementalSync, runInitialSync } from '../sync';

/** An account whose last sync is older than this is caught up by the daily job (CONTRACT.md A7). */
export const STALE_SYNC_AFTER_MS = 24 * 60 * 60 * 1000;

export interface StaleSyncDeps {
  users: Pick<UsersStore, 'listUsersNeedingSync' | 'saveSyncState' | 'setReauthRequired'>;
  messages: MessagesStore;
  /** Opens an authorized mailbox for the account (see createMailboxOpener). */
  openMailbox: (user: UserRecord) => Pick<OpenedMailbox, 'listChanges' | 'getMessage' | 'listMessages' | 'getSyncCursor' | 'flushTokenWrites'>;
  now?: () => Date;
  log?: (message: string, detail?: unknown) => void;
}

export interface StaleSyncSummary {
  /** Accounts whose last sync was older than 24 hours (or that never synced). */
  staleAccounts: number;
  staleSynced: number;
  /** Accounts newly flagged reauth_required because Gmail reported the token revoked. */
  reauthRequired: number;
  /** Other per-account failures (logged, not fatal). */
  staleFailed: number;
}

/**
 * The safety net for dropped or delayed Pub/Sub notifications: for each account without a sync in the last 24 hours,
 * applies the history delta since its stored history_id (a fresh 50-message sync when it has none or the cursor
 * expired). One bounded history.list per stale account per day, never a loop, and one account failing never stops
 * the others. Each account is handled once per run.
 */
export async function syncStaleAccounts(deps: StaleSyncDeps): Promise<StaleSyncSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((message, detail) => console.error(message, detail ?? ''));
  const stale = await deps.users.listUsersNeedingSync(new Date(now.getTime() - STALE_SYNC_AFTER_MS).toISOString());
  const summary: StaleSyncSummary = { staleAccounts: stale.length, staleSynced: 0, reauthRequired: 0, staleFailed: 0 };

  for (const user of stale) {
    let mailbox: ReturnType<StaleSyncDeps['openMailbox']> | undefined;
    try {
      mailbox = deps.openMailbox(user);
      const syncDeps = { mailbox, messages: deps.messages, users: deps.users, now: deps.now, fallbackLabel: 'INBOX' };
      const syncUser = { id: user.id, googleId: user.googleId };
      if (user.historyId) await runIncrementalSync(syncDeps, syncUser, user.historyId);
      else await runInitialSync(syncDeps, syncUser, { label: 'INBOX' });
      summary.staleSynced += 1;
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'token_revoked') {
        try {
          await deps.users.setReauthRequired(user.googleId, true);
          summary.reauthRequired += 1;
        } catch (flagErr) {
          summary.staleFailed += 1;
          log('could not flag the account for re-authentication', flagErr);
        }
      } else {
        summary.staleFailed += 1;
        log('stale-account sync failed', { user: user.googleId, error: err instanceof Error ? err.message : err });
      }
    } finally {
      try {
        await mailbox?.flushTokenWrites();
      } catch (flushErr) {
        log('token write failed during stale-account sync', flushErr);
      }
    }
  }
  return summary;
}
