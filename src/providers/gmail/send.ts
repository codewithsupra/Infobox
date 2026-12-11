import { ProviderError, SENT_BUT_UNREADABLE } from '../errors';
import type { ProviderMessage, SendInput } from '../../types/provider';
import { mapGoogleError } from './map-error';
import { buildRawMessage } from './mime';
import { normalizeGmailMessage, type GmailMessage } from './messages';

/** The slice of the Gmail API that sending uses. */
export interface GmailSendApi {
  users: {
    messages: {
      send(params: {
        userId: string;
        requestBody: { raw: string; threadId?: string };
      }): Promise<{ data: { id?: string | null; threadId?: string | null; labelIds?: string[] | null } }>;
      get(params: { userId: string; id: string; format: 'full' }): Promise<{ data: GmailMessage }>;
    };
  };
}

/**
 * Sends through users.messages.send as the authenticated user, then reads the sent message back (format FULL)
 * and normalises it: the send response itself only carries id, threadId and labelIds.
 * Sending is not idempotent, so nothing here retries.
 */
export async function sendGmailMessage(api: GmailSendApi, input: SendInput): Promise<ProviderMessage> {
  let sentId: string;
  try {
    const { data } = await api.users.messages.send({
      userId: 'me',
      requestBody: { raw: buildRawMessage(input), ...(input.threadId ? { threadId: input.threadId } : {}) },
    });
    if (!data.id) throw new ProviderError('upstream', 'send response had no message id');
    sentId = data.id;
  } catch (err) {
    const mapped = mapGoogleError(err);
    // Gmail answers 404 (or 400 for a malformed id) when the thread is not in this mailbox.
    if (input.threadId && mapped.kind === 'invalid_request') {
      throw new ProviderError('not_found', 'the thread was not found for this account', { cause: err });
    }
    throw mapped;
  }

  try {
    const { data } = await api.users.messages.get({ userId: 'me', id: sentId, format: 'full' });
    return normalizeGmailMessage(data);
  } catch (err) {
    const mapped = mapGoogleError(err);
    throw new ProviderError(
      'upstream',
      `message ${sentId} ${SENT_BUT_UNREADABLE}; do not retry the send. ${mapped.message}`,
      { cause: err },
    );
  }
}
