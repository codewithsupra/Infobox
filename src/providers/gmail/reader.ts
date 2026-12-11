import { ProviderError } from '../errors';
import type { AccountSession, ListMessagesQuery, Page, ProviderMessage } from '../../types/provider';
import { mapGoogleError } from './map-error';
import { normalizeGmailMessage, type GmailMessage } from './messages';

/** The slice of the Gmail API that the reader uses. */
export interface GmailMessagesApi {
  users: {
    messages: {
      list(params: {
        userId: string;
        labelIds?: string[];
        maxResults?: number;
        pageToken?: string;
      }): Promise<{ data: { messages?: Array<{ id?: string | null }> | null; nextPageToken?: string | null } }>;
      get(params: { userId: string; id: string; format: 'full' }): Promise<{ data: GmailMessage }>;
    };
    getProfile(params: { userId: string }): Promise<{ data: { historyId?: string | null } }>;
  };
}

const MAX_PAGE_SIZE = 500;
const UNREAD_LABEL = 'UNREAD';

/** The read side of a Gmail AccountSession (list, get, sync cursor). Sending and change feeds come in later units. */
export class GmailReader implements Pick<AccountSession, 'listMessages' | 'getMessage' | 'getSyncCursor'> {
  constructor(
    private readonly api: GmailMessagesApi,
    private readonly concurrency = 10,
  ) {}

  /** Lists one page: messages.list for ids (labelIds, pageToken), then messages.get FULL for each id. */
  async listMessages(query: ListMessagesQuery): Promise<Page<ProviderMessage>> {
    const labelIds = [query.label, query.unreadOnly ? UNREAD_LABEL : undefined].filter(
      (label): label is string => typeof label === 'string' && label !== '',
    );
    let data: { messages?: Array<{ id?: string | null }> | null; nextPageToken?: string | null };
    try {
      ({ data } = await this.api.users.messages.list({
        userId: 'me',
        ...(labelIds.length > 0 ? { labelIds } : {}),
        maxResults: Math.min(Math.max(Math.trunc(query.limit), 1), MAX_PAGE_SIZE),
        ...(query.cursor ? { pageToken: query.cursor } : {}),
      }));
    } catch (err) {
      throw mapGoogleError(err);
    }

    const ids = (data.messages ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
    const items: ProviderMessage[] = [];
    for (let i = 0; i < ids.length; i += this.concurrency) {
      const batch = await Promise.all(ids.slice(i, i + this.concurrency).map((id) => this.fetchOrSkip(id)));
      for (const message of batch) if (message) items.push(message);
    }
    return { items, nextCursor: data.nextPageToken ?? null };
  }

  async getMessage(id: string): Promise<ProviderMessage> {
    try {
      const { data } = await this.api.users.messages.get({ userId: 'me', id, format: 'full' });
      return normalizeGmailMessage(data);
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  async getSyncCursor(): Promise<string> {
    try {
      const { data } = await this.api.users.getProfile({ userId: 'me' });
      if (!data.historyId) {
        throw new ProviderError('upstream', 'profile response had no historyId');
      }
      return data.historyId;
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  /** A message deleted between list and get is skipped; any other failure propagates. */
  private async fetchOrSkip(id: string): Promise<ProviderMessage | null> {
    try {
      return await this.getMessage(id);
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'not_found') return null;
      throw err;
    }
  }
}
