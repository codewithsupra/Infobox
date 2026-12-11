import type { UserRecord, UsersStore } from '../db/users';
import { ProviderError } from '../providers/errors';
import type { OpenedMailbox } from '../providers/gmail/session';

/** Renew a watch once it is closer than this to expiring (Gmail stops notifying after 7 days). */
export const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface RenewWatchDeps {
  users: Pick<UsersStore, 'listUsersNeedingWatchRenewal' | 'saveWatchExpiry' | 'setReauthRequired'>;
  /** Opens an authorized mailbox for the account (see createMailboxOpener). */
  openMailbox: (user: UserRecord) => Pick<OpenedMailbox, 'watchChanges' | 'flushTokenWrites'>;
  now?: () => Date;
  log?: (message: string, detail?: unknown) => void;
}

export interface RenewSummary {
  /** Accounts whose watch was due. */
  accounts: number;
  watchRenewed: number;
  /** Accounts newly flagged reauth_required because Gmail reported the token revoked. */
  reauthRequired: number;
  /** Other per-account failures (logged, not fatal). */
  failed: number;
}

/**
 * Renews the Gmail watch of every account whose watch_expiry is null or within 24 hours, by calling users.watch with
 * the Pub/Sub topic and storing the new expiry. The historyId in the watch response is ignored: history_id stays as
 * it is, so the next delta still starts where the last one ended. One account failing never stops the others.
 * Each account is handled exactly once per run.
 */
export async function renewWatches(deps: RenewWatchDeps): Promise<RenewSummary> {
  const now = (deps.now ?? (() => new Date()))();
  const log = deps.log ?? ((message, detail) => console.error(message, detail ?? ''));
  const due = await deps.users.listUsersNeedingWatchRenewal(new Date(now.getTime() + RENEW_WINDOW_MS).toISOString());
  const summary: RenewSummary = { accounts: due.length, watchRenewed: 0, reauthRequired: 0, failed: 0 };

  for (const user of due) {
    let mailbox: ReturnType<RenewWatchDeps['openMailbox']> | undefined;
    try {
      mailbox = deps.openMailbox(user);
      const watch = await mailbox.watchChanges();
      await deps.users.saveWatchExpiry(user.googleId, watch.expiresAt);
      summary.watchRenewed += 1;
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'token_revoked') {
        try {
          await deps.users.setReauthRequired(user.googleId, true);
          summary.reauthRequired += 1;
        } catch (flagErr) {
          summary.failed += 1;
          log('could not flag the account for re-authentication', flagErr);
        }
      } else {
        summary.failed += 1;
        log('watch renewal failed for an account', { user: user.googleId, error: err instanceof Error ? err.message : err });
      }
    } finally {
      try {
        await mailbox?.flushTokenWrites();
      } catch (flushErr) {
        log('token write failed during watch renewal', flushErr);
      }
    }
  }
  return summary;
}
