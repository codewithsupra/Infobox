-- 0002: messages. One row per Gmail message per user. Idempotent: safe to re-run.
--
-- Shaped to Session A's repository layer (src/db/messages.ts). Every query must
-- filter by user_id (the service-role key bypasses RLS).

create table if not exists messages (
  id                 bigserial   primary key,
  user_id            uuid        not null references users (id) on delete cascade,
  gmail_id           text        not null,
  thread_id          text        not null,
  history_id         text        not null,
  from_name          text,
  from_address       text,
  to_address         jsonb       not null default '[]'::jsonb,   -- {name,email}[]
  cc                 jsonb       not null default '[]'::jsonb,
  bcc                jsonb       not null default '[]'::jsonb,
  subject            text,
  date_header        timestamptz,
  message_id_header  text,
  in_reply_to        text,
  body_plain         text,
  body_html          text,
  snippet            text        not null default '',
  label_ids          text[]      not null default '{}',
  is_read            boolean     not null,
  is_starred         boolean     not null default false,
  internal_date      timestamptz not null,
  size_estimate      integer     not null,
  synced_at          timestamptz not null default now()
);

-- Constraints are added in guarded blocks so a re-run converges even if the
-- table pre-existed without them.
do $$
begin
  -- Upsert conflict target (user_id,gmail_id): Gmail ids are unique per mailbox only.
  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_user_gmail_id_key') then
    alter table messages
      add constraint messages_user_gmail_id_key unique (user_id, gmail_id);
  end if;

  -- The flags are derived from label_ids; a CHECK keeps them consistent while
  -- still letting the server write labels and flags together.
  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_is_read_matches_labels') then
    alter table messages
      add constraint messages_is_read_matches_labels
      check (is_read = not ('UNREAD' = any (label_ids)));
  end if;

  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_is_starred_matches_labels') then
    alter table messages
      add constraint messages_is_starred_matches_labels
      check (is_starred = ('STARRED' = any (label_ids)));
  end if;

  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_address_arrays') then
    alter table messages
      add constraint messages_address_arrays
      check (jsonb_typeof(to_address) = 'array'
         and jsonb_typeof(cc)         = 'array'
         and jsonb_typeof(bcc)        = 'array');
  end if;
end
$$;

-- List paging: ORDER BY internal_date DESC, gmail_id DESC
create index if not exists messages_list_idx
  on messages (user_id, internal_date desc, gmail_id desc);

-- Unread filter
create index if not exists messages_unread_idx
  on messages (user_id, internal_date desc)
  where not is_read;

-- Label filter (label_ids @> '{INBOX}')
create index if not exists messages_label_ids_idx
  on messages using gin (label_ids);
