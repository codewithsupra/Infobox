import type { SupabaseClient } from '@supabase/supabase-js';
import type { ProviderMessage } from '../types/provider';
import { getSupabase } from './client';

/** Persists normalised messages; the OAuth/sync layers depend on this interface, tests use an in-memory one. */
export interface MessagesStore {
  /** Upserts on (user_id, gmail_id) and returns how many messages were written. */
  upsertMessages(userId: string, messages: ProviderMessage[]): Promise<number>;
  /** Removes permanently deleted messages (by provider id) for this user only. */
  deleteMessages(userId: string, ids: string[]): Promise<void>;
}

/** Keyset position of the last item of a page: ordered by internal_date desc, then gmail_id desc. */
export interface ListPosition {
  internalDate: string;
  id: string;
}

export interface ListFilter {
  /** Rows to return. */
  limit: number;
  after?: ListPosition;
  label?: string;
  unread?: boolean;
}

/** Read side of the stored copy; every query filters by user_id (the service role bypasses RLS). */
export interface MessageReader {
  listMessages(userId: string, filter: ListFilter): Promise<MessageRow[]>;
  getMessageRow(userId: string, id: string): Promise<MessageRow | null>;
  /** Writes the labels plus the read and starred flags derived from them; null when the row does not exist. */
  updateLabels(userId: string, id: string, labels: string[]): Promise<MessageRow | null>;
}

export interface MessageRow {
  user_id: string;
  gmail_id: string;
  thread_id: string;
  history_id: string;
  from_name: string | null;
  from_address: string | null;
  to_address: unknown[];
  cc: unknown[];
  bcc: unknown[];
  subject: string | null;
  date_header: string | null;
  message_id_header: string | null;
  in_reply_to: string | null;
  body_plain: string | null;
  body_html: string | null;
  snippet: string;
  label_ids: string[];
  is_read: boolean;
  is_starred: boolean;
  internal_date: string;
  size_estimate: number;
  synced_at: string;
}

export function toMessageRow(userId: string, message: ProviderMessage, syncedAt: Date = new Date()): MessageRow {
  return {
    user_id: userId,
    gmail_id: message.id,
    thread_id: message.threadId,
    history_id: message.syncCursor,
    from_name: message.from?.name ?? null,
    from_address: message.from?.email ?? null,
    to_address: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    date_header: message.date,
    message_id_header: message.messageIdHeader,
    in_reply_to: message.inReplyTo,
    body_plain: message.text,
    body_html: message.html,
    snippet: message.snippet,
    label_ids: message.labels,
    is_read: message.isRead,
    is_starred: message.isStarred,
    internal_date: message.receivedAt,
    size_estimate: message.sizeBytes,
    synced_at: syncedAt.toISOString(),
  };
}

const UPSERT_CHUNK = 50;

const ROW_COLUMNS =
  'user_id, gmail_id, thread_id, history_id, from_name, from_address, to_address, cc, bcc, subject, date_header, message_id_header, in_reply_to, body_plain, body_html, snippet, label_ids, is_read, is_starred, internal_date, size_estimate, synced_at';

// Cursor parts reach the query as a PostgREST filter string, so only a strict alphabet is allowed through.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const SAFE_LABEL = /^[A-Za-z0-9_\-. /]+$/;

export function createSupabaseMessagesStore(client: SupabaseClient = getSupabase()): MessagesStore & MessageReader {
  return {
    async listMessages(userId, filter) {
      let query = client.from('messages').select(ROW_COLUMNS).eq('user_id', userId);
      if (filter.label !== undefined) {
        if (!SAFE_LABEL.test(filter.label)) return [];
        query = query.contains('label_ids', [filter.label]);
      }
      if (filter.unread === true) query = query.eq('is_read', false);
      if (filter.unread === false) query = query.eq('is_read', true);
      if (filter.after) {
        const { internalDate, id } = filter.after;
        const iso = new Date(internalDate).toISOString();
        if (!SAFE_ID.test(id)) throw new Error('invalid list position');
        query = query.or(`internal_date.lt.${iso},and(internal_date.eq.${iso},gmail_id.lt.${id})`);
      }
      const { data, error } = await query
        .order('internal_date', { ascending: false })
        .order('gmail_id', { ascending: false })
        .limit(filter.limit);
      if (error) throw new Error(`messages.listMessages failed: ${error.message}`);
      return (data ?? []) as unknown as MessageRow[];
    },

    async getMessageRow(userId, id) {
      const { data, error } = await client.from('messages').select(ROW_COLUMNS).eq('user_id', userId).eq('gmail_id', id).maybeSingle();
      if (error) throw new Error(`messages.getMessageRow failed: ${error.message}`);
      return (data as unknown as MessageRow | null) ?? null;
    },

    async updateLabels(userId, id, labels) {
      const { data, error } = await client
        .from('messages')
        .update({ label_ids: labels, is_read: !labels.includes('UNREAD'), is_starred: labels.includes('STARRED') })
        .eq('user_id', userId)
        .eq('gmail_id', id)
        .select(ROW_COLUMNS)
        .maybeSingle();
      if (error) throw new Error(`messages.updateLabels failed: ${error.message}`);
      return (data as unknown as MessageRow | null) ?? null;
    },

    async upsertMessages(userId, messages) {
      let written = 0;
      for (let i = 0; i < messages.length; i += UPSERT_CHUNK) {
        const rows = messages.slice(i, i + UPSERT_CHUNK).map((m) => toMessageRow(userId, m));
        // Conflict target is (user_id, gmail_id): Gmail ids are only unique within one mailbox.
        const { error } = await client.from('messages').upsert(rows, { onConflict: 'user_id,gmail_id' });
        if (error) throw new Error(`messages.upsertMessages failed: ${error.message}`);
        written += rows.length;
      }
      return written;
    },

    async deleteMessages(userId, ids) {
      for (let i = 0; i < ids.length; i += UPSERT_CHUNK) {
        const { error } = await client
          .from('messages')
          .delete()
          .eq('user_id', userId)
          .in('gmail_id', ids.slice(i, i + UPSERT_CHUNK));
        if (error) throw new Error(`messages.deleteMessages failed: ${error.message}`);
      }
    },
  };
}
