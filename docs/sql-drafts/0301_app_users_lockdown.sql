-- 0301 DRAFT: app_users, a second lock. Run only after the release that reads staff names on the server is live.
-- 1. Signed-in and signed-out users lose the insert, update and delete rights that row security already blocks.
-- 2. A signed-in account reads its own row only, not every name, email and phone number.
-- The Clubhouse server uses the service role, which neither change touches.
begin;
revoke insert, update, delete, truncate on public.app_users from anon, authenticated;
revoke select on public.app_users from anon;

do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'app_users' and cmd in ('SELECT', 'ALL') loop
    execute format('drop policy %I on public.app_users', p.policyname);
  end loop;
end $$;
create policy app_users_read_own_row on public.app_users for select to authenticated
  using (lower(email) = lower(auth.jwt() ->> 'email'));

do $$ begin
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'app_users') <> 1 then raise exception 'expected exactly one policy on app_users'; end if;
  if has_table_privilege('authenticated', 'public.app_users', 'update') or has_table_privilege('anon', 'public.app_users', 'select') then raise exception 'a right is still there'; end if;
end $$;
commit;
