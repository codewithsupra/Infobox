// Row types matching migrations/ (CONTRACT.md §5). Owned by the schema session.
// Session A defines its own types in src/types/ and must not import from here
// until the schema branch has merged.

export type AddressJson = { name: string | null; email: string };

export type UserRow = {
  id: string; // uuid
  google_sub: string;
  email: string;
  created_at: string; // timestamptz, ISO 8601
};

export type GmailAccountRow = {
  user_id: string; // uuid, PK and FK -> users.id
  refresh_token_encrypted: string; // bytea; PostgREST returns it as a "\\x…" hex string
  history_id: string | null; // uint64 as text
  last_synced_at: string | null;
  watch_expiration: string | null;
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
  from_email: string | null;
  to: AddressJson[];
  cc: AddressJson[];
  bcc: AddressJson[];
  subject: string | null;
  date_header: string | null;
  message_id_header: string | null;
  in_reply_to: string | null;
  body_text: string | null;
  body_html: string | null;
  snippet: string;
  label_ids: string[];
  is_read: boolean;
  internal_date: string;
  size_estimate: number;
  synced_at: string;
};

type WithoutServerFields<T, K extends keyof T> = Omit<T, K>;

export type UserInsert = WithoutServerFields<UserRow, 'id' | 'created_at'> &
  Partial<Pick<UserRow, 'id' | 'created_at'>>;

export type GmailAccountInsert = WithoutServerFields<
  GmailAccountRow,
  'history_id' | 'last_synced_at' | 'watch_expiration' | 'created_at' | 'updated_at'
> &
  Partial<
    Pick<
      GmailAccountRow,
      'history_id' | 'last_synced_at' | 'watch_expiration' | 'created_at' | 'updated_at'
    >
  >;

export type MessageInsert = WithoutServerFields<
  MessageRow,
  'id' | 'to' | 'cc' | 'bcc' | 'snippet' | 'label_ids' | 'synced_at'
> &
  Partial<Pick<MessageRow, 'to' | 'cc' | 'bcc' | 'snippet' | 'label_ids' | 'synced_at'>>;

export type Database = {
  public: {
    Tables: {
      users: { Row: UserRow; Insert: UserInsert };
      gmail_accounts: { Row: GmailAccountRow; Insert: GmailAccountInsert };
      messages: { Row: MessageRow; Insert: MessageInsert };
    };
  };
};
