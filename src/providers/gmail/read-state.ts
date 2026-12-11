import { ProviderError } from '../errors';
import type { ReadStateResult } from '../../types/provider';
import { mapGoogleError } from './map-error';

/** The slice of the Gmail API that read-state changes use. */
export interface GmailModifyApi {
  users: {
    messages: {
      modify(params: {
        userId: string;
        id: string;
        requestBody: { addLabelIds?: string[]; removeLabelIds?: string[] };
      }): Promise<{ data: { id?: string | null; labelIds?: string[] | null } }>;
      batchModify(params: {
        userId: string;
        requestBody: { ids: string[]; addLabelIds?: string[]; removeLabelIds?: string[] };
      }): Promise<unknown>;
      get(params: { userId: string; id: string; format: 'minimal' }): Promise<{ data: { id?: string | null; labelIds?: string[] | null } }>;
    };
  };
}

const UNREAD_LABEL = 'UNREAD';

/**
 * Marks messages read (removes UNREAD) or unread (adds it) and returns each message's labels afterwards.
 * One id uses messages.modify, which returns the labels; several use messages.batchModify (which returns nothing),
 * then read each message's labels back. The change is idempotent.
 */
export async function setGmailReadState(api: GmailModifyApi, ids: string[], read: boolean): Promise<ReadStateResult[]> {
  if (ids.length === 0) return [];
  const labelChange = read ? { removeLabelIds: [UNREAD_LABEL] } : { addLabelIds: [UNREAD_LABEL] };
  try {
    if (ids.length === 1) {
      const { data } = await api.users.messages.modify({ userId: 'me', id: ids[0], requestBody: labelChange });
      return [toResult(ids[0], data.labelIds)];
    }
    await api.users.messages.batchModify({ userId: 'me', requestBody: { ids, ...labelChange } });
    const results: ReadStateResult[] = [];
    for (const id of ids) {
      const { data } = await api.users.messages.get({ userId: 'me', id, format: 'minimal' });
      results.push(toResult(id, data.labelIds));
    }
    return results;
  } catch (err) {
    throw mapGoogleError(err);
  }
}

function toResult(id: string, labelIds: string[] | null | undefined): ReadStateResult {
  if (!Array.isArray(labelIds)) {
    throw new ProviderError('upstream', `Gmail returned no labels for message ${id}`);
  }
  return { id, labels: labelIds, isRead: !labelIds.includes(UNREAD_LABEL) };
}
