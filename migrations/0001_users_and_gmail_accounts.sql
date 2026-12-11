-- 0001: users. Idempotent: safe to re-run.
--
-- Matches CONTRACT v1.5 §5 and Session A's repository layer (src/db/users.ts):
-- identity, OAuth tokens and Gmail watch/sync state all live on one row per
-- user. (The file keeps its original name; there is no gmail_accounts table.)
-- OAuth `state` is a stateless signed JWT (CONTRACT §4.1), so it is not stored.
--
-- Tokens are stored as text in the Engine's "v1:<iv>:<tag>:<ciphertext>"
-- envelope (AES-256-GCM, CONTRACT A5). Never plaintext.

create table if not exists users (
  id                       uuid        primary key default gen_random_uuid(),
  google_id                text        not null unique,   -- Google `sub`; upsert conflict target
  email                    text,
  access_token_encrypted   text,
  refresh_token_encrypted  text,                          -- kept when a re-login returns none
  token_expiry             timestamptz,
  history_id               text,                          -- last processed Gmail historyId (uint64 as text)
  watch_expiry             timestamptz,                   -- users.watch expiry (§4.6)
  reauth_required          boolean     not null default false,  -- set when the token is revoked
  last_synced_at           timestamptz,                   -- drives the 60s on-demand sync check (A2)
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create or replace function set_updated_at() returns trigger
language plpgsql as $fn$
begin
  new.updated_at = now();
  return new;
end;
$fn$;

drop trigger if exists users_set_updated_at on users;
create trigger users_set_updated_at
  before update on users
  for each row execute function set_updated_at();
