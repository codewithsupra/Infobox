-- Reverse of 0003. Safe to re-run, and safe if the tables are already gone.
do $$
declare
  t text;
begin
  foreach t in array array['users', 'gmail_accounts', 'messages'] loop
    if to_regclass(format('public.%I', t)) is not null then
      execute format('drop policy if exists deny_all on %I', t);
      execute format('alter table %I disable row level security', t);
    end if;
  end loop;
end
$$;
