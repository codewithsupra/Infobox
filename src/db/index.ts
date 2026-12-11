import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageInsert, MessageRow, UserRow } from '../../types/database';
import type { ProviderMessage } from '../types/provider';
import { getSupabase } from './client';
import { toMessageRow } from './messages';

export { getSupabase } from './client';
export * from './messages';
export * from './users';

/** Fields of a token write. Only the fields present are written (a refresh is usually not re-issued). */
export interface TokenFields {
  accessTokenEncrypted?: string;
  refreshTokenEncrypted?: string;
  tokenExpiry?: string | null;
}

export interface Db {
  /** Upserts one message for the user (conflict target user_id,gmail_id) and returns the stored row. */
  upsertMessage(userId: string, message: ProviderMessage): Promise<MessageRow>;
  /** The user row for users.id, or null. */
  getUser(userId: string): Promise<UserRow | null>;
  /** Writes new encrypted tokens and expiry; called by the token persistence listener. Values must already be encrypted. */
  updateUserTokens(userId: string, tokens: TokenFields): Promise<void>;
  /** Writes users.history_id after a sync (and last_synced_at when `syncedAt` is given). */
  updateHistoryId(userId: string, historyId: string, syncedAt?: string): Promise<void>;
  /** Writes the new watch expiry after a renewal. history_id is left alone. */
  updateWatchExpiry(userId: string, watchExpiry: string): Promise<void>;
}

function fail(action: string, error: { message: string }): never {
  throw new Error(`db.${action} failed: ${error.message}`);
}

/**
 * The database layer keyed by users.id. Uses the service-role client, which bypasses row-level security,
 * so every query here is scoped by user explicitly. Row shapes come from types/database.ts.
 */
export function createDb(client: SupabaseClient = getSupabase()): Db {
  return {
    async upsertMessage(userId, message) {
      const row: MessageInsert = toMessageRow(userId, message) as unknown as MessageInsert;
      // Gmail ids are unique only within one mailbox, so the conflict target includes the user.
      const { data, error } = await client.from('messages').upsert(row, { onConflict: 'user_id,gmail_id' }).select().single();
      if (error) fail('upsertMessage', error);
      return data as unknown as MessageRow;
    },

    async getUser(userId) {
      const { data, error } = await client.from('users').select('*').eq('id', userId).maybeSingle();
      if (error) fail('getUser', error);
      return (data as unknown as UserRow | null) ?? null;
    },

    async updateUserTokens(userId, tokens) {
      const patch: Partial<Pick<UserRow, 'access_token_encrypted' | 'refresh_token_encrypted' | 'token_expiry'>> = {};
      if (tokens.accessTokenEncrypted !== undefined) patch.access_token_encrypted = tokens.accessTokenEncrypted;
      if (tokens.refreshTokenEncrypted !== undefined) patch.refresh_token_encrypted = tokens.refreshTokenEncrypted;
      if (tokens.tokenExpiry !== undefined) patch.token_expiry = tokens.tokenExpiry;
      if (Object.keys(patch).length === 0) return;
      const { error } = await client.from('users').update(patch).eq('id', userId);
      if (error) fail('updateUserTokens', error);
    },

    async updateHistoryId(userId, historyId, syncedAt) {
      const patch: Partial<Pick<UserRow, 'history_id' | 'last_synced_at'>> = { history_id: historyId };
      if (syncedAt !== undefined) patch.last_synced_at = syncedAt;
      const { error } = await client.from('users').update(patch).eq('id', userId);
      if (error) fail('updateHistoryId', error);
    },

    async updateWatchExpiry(userId, watchExpiry) {
      // Gmail's watch response carries no resource id, so there is nothing else to store.
      const { error } = await client.from('users').update({ watch_expiry: watchExpiry }).eq('id', userId);
      if (error) fail('updateWatchExpiry', error);
    },
  };
}
