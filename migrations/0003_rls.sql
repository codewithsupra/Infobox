-- 0003: row-level security, deny-all. Idempotent: safe to re-run.
--
-- The Engine reaches Supabase with the service-role key, which bypasses RLS,
-- and filters every query by user_id (CONTRACT.md §7). The Engine signs its own
-- JWTs rather than using Supabase Auth, so there is no auth.uid() to key
-- own-row policies on. Instead: RLS on, and the API roles (anon,
-- authenticated) get no access at all.
--
-- anon/authenticated exist on Supabase but not on plain Postgres; only the
-- roles that exist are touched, so this file also runs on a local cluster.

alter table users          enable row level security;
alter table gmail_accounts enable row level security;
alter table messages       enable row level security;

do $$
declare
  t     text;
  roles text;
begin
  select string_agg(quote_ident(rolname), ', ' order by rolname)
    into roles
    from pg_roles
   where rolname in ('anon', 'authenticated');

  foreach t in array array['users', 'gmail_accounts', 'messages'] loop
    execute format('drop policy if exists deny_all on %I', t);
    if roles is not null then
      execute format(
        'create policy deny_all on %I for all to %s using (false) with check (false)',
        t, roles);
      execute format('revoke all on %I from %s', t, roles);
    end if;
  end loop;
end
$$;
