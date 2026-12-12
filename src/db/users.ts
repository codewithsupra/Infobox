import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from './client';

/** A row of the users table, in camelCase. Token fields hold encrypted values (v1:...), never plaintext. */
export interface UserRecord {
  id: string;
  googleId: string;
  email: string | null;
  accessTokenEncrypted: string | null;
  refreshTokenEncrypted: string | null;
  tokenExpiry: string | null;
  historyId: string | null;
  watchExpiry: string | null;
  reauthRequired: boolean;
  /** ISO 8601 time of the last completed sync; null before the first one. */
  lastSyncedAt: string | null;
}

export interface UpsertUserInput {
  googleId: string;
  email: string | null;
  accessTokenEncrypted: string;
  /** Null leaves any stored refresh token untouched. */
  refreshTokenEncrypted: string | null;
  tokenExpiry: string | null;
}

/** Only the fields present are written. */
export interface TokenUpdate {
  accessTokenEncrypted?: string;
  refreshTokenEncrypted?: string;
  tokenExpiry?: string | null;
}

export interface SyncState {
  historyId: string;
  /** ISO 8601 time the sync completed. */
  syncedAt: string;
}

export interface WatchState {
  watchExpiry: string;
  historyId: string;
}

/** The repository interface the OAuth layer depends on; tests use an in-memory implementation. */
export interface UsersStore {
  /** Inserts or updates on google_id; clears reauth_required (a fresh login). */
  upsertUser(input: UpsertUserInput): Promise<UserRecord>;
  getUserTokens(googleId: string): Promise<UserRecord | null>;
  /** Finds the account for a mailbox address (case-insensitive); null when none matches. */
  findUserByEmail(email: string): Promise<UserRecord | null>;
  /** Finds the account by users.id (the JWT subject). */
  findUserById(id: string): Promise<UserRecord | null>;
  updateUserTokens(googleId: string, update: TokenUpdate): Promise<void>;
  saveWatch(googleId: string, watch: WatchState): Promise<void>;
  /** Stores only the new watch_expiry (a renewal): history_id is left alone so no changes are skipped. */
  saveWatchExpiry(googleId: string, watchExpiry: string): Promise<void>;
  /** Accounts without reauth_required whose watch_expiry is null or earlier than `before` (ISO 8601). */
  listUsersNeedingWatchRenewal(before: string): Promise<UserRecord[]>;
  /** Accounts without reauth_required that were never synced or last synced before `before` (ISO 8601). */
  listUsersNeedingSync(before: string): Promise<UserRecord[]>;
  /** Records the change cursor (history_id) and last_synced_at after a sync. */
  saveSyncState(googleId: string, state: SyncState): Promise<void>;
  setReauthRequired(googleId: string, required: boolean): Promise<void>;
}

interface UserRow {
  id: string;
  google_id: string;
  email: string | null;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expiry: string | null;
  history_id: string | null;
  watch_expiry: string | null;
  reauth_required: boolean;
  last_synced_at: string | null;
}

const COLUMNS =
  'id, google_id, email, access_token_encrypted, refresh_token_encrypted, token_expiry, history_id, watch_expiry, reauth_required, last_synced_at';

function toRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    googleId: row.google_id,
    email: row.email,
    accessTokenEncrypted: row.access_token_encrypted,
    refreshTokenEncrypted: row.refresh_token_encrypted,
    tokenExpiry: row.token_expiry,
    historyId: row.history_id,
    watchExpiry: row.watch_expiry,
    reauthRequired: row.reauth_required,
    lastSyncedAt: row.last_synced_at,
  };
}

function fail(action: string, error: { message: string }): never {
  throw new Error(`users.${action} failed: ${error.message}`);
}

export function createSupabaseUsersStore(client: SupabaseClient = getSupabase()): UsersStore {
  return {
    async upsertUser(input) {
      const row: Record<string, string | boolean | null> = {
        google_id: input.googleId,
        email: input.email,
        access_token_encrypted: input.accessTokenEncrypted,
        token_expiry: input.tokenExpiry,
        reauth_required: false,
      };
      if (input.refreshTokenEncrypted !== null) {
        row.refresh_token_encrypted = input.refreshTokenEncrypted;
      }
      const { data, error } = await client
        .from('users')
        .upsert(row, { onConflict: 'google_id' })
        .select(COLUMNS)
        .single();
      if (error) fail('upsertUser', error);
      return toRecord(data as unknown as UserRow);
    },

    async getUserTokens(googleId) {
      const { data, error } = await client.from('users').select(COLUMNS).eq('google_id', googleId).maybeSingle();
      if (error) fail('getUserTokens', error);
      return data ? toRecord(data as unknown as UserRow) : null;
    },

    async findUserByEmail(email) {
      // ilike is case-insensitive; escape the wildcard characters (underscore is common in addresses).
      const pattern = email.replace(/[\\%_]/g, (c) => `\\${c}`);
      const { data, error } = await client.from('users').select(COLUMNS).ilike('email', pattern).limit(1);
      if (error) fail('findUserByEmail', error);
      const row = (data as unknown as UserRow[] | null)?.[0];
      return row ? toRecord(row) : null;
    },

    async findUserById(id) {
      const { data, error } = await client.from('users').select(COLUMNS).eq('id', id).maybeSingle();
      if (error) fail('findUserById', error);
      return data ? toRecord(data as unknown as UserRow) : null;
    },

    async updateUserTokens(googleId, update) {
      const row: Record<string, string | null> = {};
      if (update.accessTokenEncrypted !== undefined) row.access_token_encrypted = update.accessTokenEncrypted;
      if (update.refreshTokenEncrypted !== undefined) row.refresh_token_encrypted = update.refreshTokenEncrypted;
      if (update.tokenExpiry !== undefined) row.token_expiry = update.tokenExpiry;
      if (Object.keys(row).length === 0) return;
      const { error } = await client.from('users').update(row).eq('google_id', googleId);
      if (error) fail('updateUserTokens', error);
    },

    async saveWatch(googleId, watch) {
      const { error } = await client
        .from('users')
        .update({ watch_expiry: watch.watchExpiry, history_id: watch.historyId })
        .eq('google_id', googleId);
      if (error) fail('saveWatch', error);
    },

    async listUsersNeedingSync(before) {
      const { data, error } = await client
        .from('users')
        .select(COLUMNS)
        .eq('reauth_required', false)
        .or(`last_synced_at.is.null,last_synced_at.lt.${new Date(before).toISOString()}`);
      if (error) fail('listUsersNeedingSync', error);
      return ((data ?? []) as unknown as UserRow[]).map(toRecord);
    },

    async saveWatchExpiry(googleId, watchExpiry) {
      const { error } = await client.from('users').update({ watch_expiry: watchExpiry }).eq('google_id', googleId);
      if (error) fail('saveWatchExpiry', error);
    },

    async listUsersNeedingWatchRenewal(before) {
      const { data, error } = await client
        .from('users')
        .select(COLUMNS)
        .eq('reauth_required', false)
        .or(`watch_expiry.is.null,watch_expiry.lt.${new Date(before).toISOString()}`);
      if (error) fail('listUsersNeedingWatchRenewal', error);
      return ((data ?? []) as unknown as UserRow[]).map(toRecord);
    },

    async saveSyncState(googleId, state) {
      const { error } = await client
        .from('users')
        .update({ history_id: state.historyId, last_synced_at: state.syncedAt })
        .eq('google_id', googleId);
      if (error) fail('saveSyncState', error);
    },

    async setReauthRequired(googleId, required) {
      const { error } = await client.from('users').update({ reauth_required: required }).eq('google_id', googleId);
      if (error) fail('setReauthRequired', error);
    },
  };
}
