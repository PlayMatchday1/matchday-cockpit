-- 0300: the right to change Warsaw's members (Ryan, 2027-01-02). Off for everyone, then granted to two accounts by id.
--
-- APPLIED by Ryan in the SQL Editor on 2027-01-02. Written here from Ryan's description of the version that was run
-- (same column, comment and constraint as the first draft, the grant by account id, and a stop unless exactly two rows
-- match); the exact text run was not pasted. Read back the same day: exactly two accounts hold it, the two below.
--
-- See src/lib/warsawMembersAccess.ts for what it opens. It is separate from can_edit_memberships, the US grant.
--
-- NO ADMIN CHECK IN THE TRIGGER, on purpose: the Clubhouse writes app_users with the service role, so the trigger
-- cannot see which person is acting. What stops a non-admin is row security (the only policy is SELECT for signed-in
-- users) and the admin check on every route that writes the table (scripts/app-users-writers-test.ts proves it).

begin;

alter table public.app_users
  add column if not exists can_edit_warsaw_members boolean not null default false;

comment on column public.app_users.can_edit_warsaw_members is
  'Members page, Warsaw only: change a price, the strike fine, a member''s price, end a membership. Opens that page for the Warsaw account. Not implied by any other box.';

-- The E2E account can never hold it, by email as well as by flag.
alter table public.app_users drop constraint if exists app_users_warsaw_members_not_machine;
alter table public.app_users add constraint app_users_warsaw_members_not_machine check (
  not (can_edit_warsaw_members and (coalesce(is_service_account, false) or lower(email) = 'clubhouse-e2e@playmatchday.com'))
);

do $$
declare n integer;
begin
  update public.app_users set can_edit_warsaw_members = true
   where id in ('50e7c3ba-e778-42eb-a960-81b69c18c1c5',   -- Ryan
                'd2692737-5197-4430-b8aa-08532f382010');  -- João
  get diagnostics n = row_count;
  if n <> 2 then raise exception 'expected exactly 2 accounts, matched %', n; end if;
end $$;

commit;

select id, full_name, city_identifier from public.app_users where can_edit_warsaw_members = true order by full_name;

-- To take it back from everyone:
--   update public.app_users set can_edit_warsaw_members = false where can_edit_warsaw_members = true;
