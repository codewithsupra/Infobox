-- 0002: messages (CONTRACT.md §5). One row per Gmail message per user.
-- Idempotent: safe to re-run. Every query must filter by user_id (the
-- service-role key bypasses RLS).

create table if not exists messages (
  id                 bigserial   primary key,
  user_id            uuid        not null references users (id) on delete cascade,
  gmail_id           text        not null,
  thread_id          text        not null,
  history_id         text        not null,
  from_name          text,
  from_email         text,
  "to"               jsonb       not null default '[]'::jsonb,   -- Address[]
  cc                 jsonb       not null default '[]'::jsonb,   -- Address[]
  bcc                jsonb       not null default '[]'::jsonb,   -- Address[]
  subject            text,
  date_header        timestamptz,
  message_id_header  text,
  in_reply_to        text,
  body_text          text,
  body_html          text,
  snippet            text        not null default '',
  label_ids          text[]      not null default '{}',
  is_read            boolean     not null,
  internal_date      timestamptz not null,
  size_estimate      integer     not null,
  synced_at          timestamptz not null default now()
);

-- Constraints are added in guarded blocks so a re-run converges even if the
-- table pre-existed without them.
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_user_gmail_id_key') then
    alter table messages
      add constraint messages_user_gmail_id_key unique (user_id, gmail_id);
  end if;

  -- is_read must stay consistent with label_ids (§5). A CHECK (not a generated
  -- column) because the server writes both is_read and label_ids on mark-read.
  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_is_read_matches_labels') then
    alter table messages
      add constraint messages_is_read_matches_labels
      check (is_read = not ('UNREAD' = any (label_ids)));
  end if;

  if not exists (select 1 from pg_constraint
                 where conrelid = 'messages'::regclass and conname = 'messages_address_arrays') then
    alter table messages
      add constraint messages_address_arrays
      check (jsonb_typeof("to") = 'array'
         and jsonb_typeof(cc)   = 'array'
         and jsonb_typeof(bcc)  = 'array');
  end if;
end
$$;

-- List paging: ORDER BY internal_date DESC, gmail_id DESC (§4.3)
create index if not exists messages_list_idx
  on messages (user_id, internal_date desc, gmail_id desc);

-- Unread filter
create index if not exists messages_unread_idx
  on messages (user_id, internal_date desc)
  where not is_read;

-- Label filter
create index if not exists messages_label_ids_idx
  on messages using gin (label_ids);
