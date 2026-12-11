// Row types matching migrations/ (CONTRACT.md v1.5 §5) and Session A's
// src/db layer. Owned by the schema session. Session A defines its own types in
// src/types/ and src/db/ and does not import from here.

export type AddressJson = { name: string | null; email: string };

export type UserRow = {
  id: string; // uuid
  google_id: string; // Google `sub`
  email: string | null;
  access_token_encrypted: string | null; // "v1:..." ciphertext, never plaintext
  refresh_token_encrypted: string | null;
  token_expiry: string | null; // timestamptz, ISO 8601
  history_id: string | null; // uint64 as text
  watch_expiry: string | null;
  reauth_required: boolean;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MessageRow = {
  id: number; // bigserial
  user_id: string;
  gmail_id: string;
  thread_id: string;
  history_id: string;
  from_name: string | null;
  from_address: string | null;
  to_address: AddressJson[];
  cc: AddressJson[];
  bcc: AddressJson[];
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
};

type Optional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export type UserInsert = Optional<
  UserRow,
  | 'id'
  | 'email'
  | 'access_token_encrypted'
  | 'refresh_token_encrypted'
  | 'token_expiry'
  | 'history_id'
  | 'watch_expiry'
  | 'reauth_required'
  | 'last_synced_at'
  | 'created_at'
  | 'updated_at'
>;

export type MessageInsert = Optional<
  MessageRow,
  'id' | 'to_address' | 'cc' | 'bcc' | 'snippet' | 'label_ids' | 'is_starred' | 'synced_at'
>;

export type Database = {
  public: {
    Tables: {
      users: { Row: UserRow; Insert: UserInsert };
      messages: { Row: MessageRow; Insert: MessageInsert };
    };
  };
};
