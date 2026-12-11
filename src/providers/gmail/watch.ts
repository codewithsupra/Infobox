import { ProviderError } from '../errors';
import type { WatchRegistration } from '../../types/provider';
import { mapGoogleError } from './map-error';

/** The slice of the Gmail API that registerWatch uses. */
export interface GmailWatchApi {
  users: {
    watch(params: {
      userId: string;
      requestBody: { topicName: string; labelIds?: string[] };
    }): Promise<{ data: { historyId?: string | null; expiration?: string | null } }>;
  };
}

/**
 * Subscribes the mailbox to push notifications on `topicName`. Calling it again renews the watch.
 * `expiration` comes back as epoch milliseconds and is returned here as an ISO 8601 string.
 */
export async function registerWatch(api: GmailWatchApi, topicName: string): Promise<WatchRegistration> {
  if (!topicName) {
    throw new ProviderError('invalid_request', 'GOOGLE_PUBSUB_TOPIC is not set');
  }
  let data: { historyId?: string | null; expiration?: string | null };
  try {
    ({ data } = await api.users.watch({ userId: 'me', requestBody: { topicName } }));
  } catch (err) {
    throw mapGoogleError(err);
  }
  const expirationMs = Number(data.expiration);
  if (!data.historyId || !Number.isFinite(expirationMs) || expirationMs <= 0) {
    throw new ProviderError('upstream', 'watch response was missing historyId or expiration');
  }
  return { expiresAt: new Date(expirationMs).toISOString(), syncCursor: data.historyId };
}
