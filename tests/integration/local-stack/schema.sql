-- LOCAL TEST STACK ONLY. A throwaway copy of CONTRACT.md §5 so the integration suite can run against a local
-- Postgres + PostgREST. The schema session's migrations/ are the source of truth for the real database;
-- the suite's preflight fails loudly if the target database does not match these columns.

do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select from pg_roles where rolname = 'authenticator') then create role authenticator noinherit login password 'postgres'; end if;
end
$$;
grant anon, service_role to authenticator;

create extension if not exists pgcrypto;

create table if not exists users (
  id                      uuid        primary key default gen_random_uuid(),
  google_id               text        not null unique,
  email                   text,
  access_token_encrypted  text,
  refresh_token_encrypted text,
  token_expiry            timestamptz,
  history_id              text,
  watch_expiry            timestamptz,
  reauth_required         boolean     not null default false,
  last_synced_at          timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create table if not exists messages (
  id                 bigserial   primary key,
  user_id            uuid        not null references users (id) on delete cascade,
  gmail_id           text        not null,
  thread_id          text        not null,
  history_id         text        not null,
  from_name          text,
  from_address       text,
  to_address         jsonb       not null default '[]'::jsonb,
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
  synced_at          timestamptz not null default now(),
  constraint messages_user_gmail_id_key unique (user_id, gmail_id),
  constraint messages_is_read_matches_labels check (is_read = not ('UNREAD' = any (label_ids))),
  constraint messages_is_starred_matches_labels check (is_starred = ('STARRED' = any (label_ids))),
  constraint messages_address_arrays check (jsonb_typeof(to_address) = 'array' and jsonb_typeof(cc) = 'array' and jsonb_typeof(bcc) = 'array')
);

create index if not exists messages_list_idx on messages (user_id, internal_date desc, gmail_id desc);
create index if not exists messages_unread_idx on messages (user_id, internal_date desc) where not is_read;
create index if not exists messages_label_ids_idx on messages using gin (label_ids);

grant usage on schema public to anon, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
