import { ProviderError } from '../errors';
import type { ChangeSet } from '../../types/provider';
import { mapGoogleError } from './map-error';

interface HistoryMessageRef {
  message?: { id?: string | null } | null;
  labelIds?: string[] | null;
}

export interface GmailHistoryRecord {
  id?: string | null;
  messagesAdded?: HistoryMessageRef[] | null;
  messagesDeleted?: HistoryMessageRef[] | null;
  labelsAdded?: HistoryMessageRef[] | null;
  labelsRemoved?: HistoryMessageRef[] | null;
}

/** The slice of the Gmail API that listChanges uses. */
export interface GmailHistoryApi {
  users: {
    history: {
      list(params: {
        userId: string;
        startHistoryId: string;
        pageToken?: string;
        maxResults?: number;
        historyTypes?: string[];
      }): Promise<{
        data: { history?: GmailHistoryRecord[] | null; nextPageToken?: string | null; historyId?: string | null };
      }>;
    };
  };
}

const HISTORY_TYPES = ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'];
const PAGE_SIZE = 500;
// A mailbox that needs more pages than this is cheaper to resync from scratch.
const MAX_PAGES = 100;

function idsOf(refs: HistoryMessageRef[] | null | undefined): string[] {
  const ids: string[] = [];
  for (const ref of refs ?? []) {
    const id = ref.message?.id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/**
 * users.history.list from `sinceCursor`, following nextPageToken. Returns the delta only.
 * A permanently deleted message wins over any earlier add or label change. A start id Gmail no
 * longer has (404) becomes 'cursor_expired'; the caller falls back to a fresh sync.
 */
export async function listGmailChanges(api: GmailHistoryApi, sinceCursor: string): Promise<ChangeSet> {
  const added = new Set<string>();
  const changed = new Set<string>();
  const deleted = new Set<string>();
  let nextSyncCursor = sinceCursor;
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    let data: Awaited<ReturnType<GmailHistoryApi['users']['history']['list']>>['data'];
    try {
      ({ data } = await api.users.history.list({
        userId: 'me',
        startHistoryId: sinceCursor,
        maxResults: PAGE_SIZE,
        historyTypes: HISTORY_TYPES,
        ...(pageToken ? { pageToken } : {}),
      }));
    } catch (err) {
      const mapped = mapGoogleError(err);
      if (mapped.kind === 'not_found') {
        throw new ProviderError('cursor_expired', 'the sync cursor is too old to resume from', { cause: err });
      }
      throw mapped;
    }

    for (const record of data.history ?? []) {
      for (const id of idsOf(record.messagesAdded)) added.add(id);
      for (const id of idsOf(record.labelsAdded)) changed.add(id);
      for (const id of idsOf(record.labelsRemoved)) changed.add(id);
      for (const id of idsOf(record.messagesDeleted)) deleted.add(id);
    }
    if (data.historyId) nextSyncCursor = data.historyId;

    if (!data.nextPageToken) {
      for (const id of deleted) {
        added.delete(id);
        changed.delete(id);
      }
      for (const id of added) changed.delete(id);
      return { added: [...added], changed: [...changed], deleted: [...deleted], nextSyncCursor };
    }
    pageToken = data.nextPageToken;
  }
  throw new ProviderError('cursor_expired', 'too many history pages to resume from');
}
