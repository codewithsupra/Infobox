-- 0001: users and gmail_accounts (CONTRACT.md §5 "Supporting tables").
-- Idempotent: safe to re-run. OAuth `state` is a stateless signed JWT (§4.1),
-- so nothing about it is stored here.

create table if not exists users (
  id          uuid        primary key default gen_random_uuid(),
  google_sub  text        not null unique,
  email       text        not null,
  created_at  timestamptz not null default now()
);

-- Webhook (§4.6) looks up the account by Pub/Sub `emailAddress`.
create index if not exists users_email_idx on users (lower(email));

-- One Gmail account per user (v1). Holds token and sync/watch state.
create table if not exists gmail_accounts (
  user_id                  uuid        primary key references users (id) on delete cascade,
  refresh_token_encrypted  bytea       not null,   -- AES-256-GCM ciphertext (A5), never plaintext
  history_id               text,                   -- last processed Gmail historyId (uint64 as text)
  last_synced_at           timestamptz,            -- drives the 60s on-demand sync check (A2)
  watch_expiration         timestamptz,            -- users.watch expiry; renewed when < 24h away
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create or replace function set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists gmail_accounts_set_updated_at on gmail_accounts;
create trigger gmail_accounts_set_updated_at
  before update on gmail_accounts
  for each row execute function set_updated_at();
