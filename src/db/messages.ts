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

export function createSupabaseMessagesStore(client: SupabaseClient = getSupabase()): MessagesStore {
  return {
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
