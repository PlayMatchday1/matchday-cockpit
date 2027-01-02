-- HELD, DO NOT RUN (Ryan, 2027-01-02). To be rewritten from the live guard on app_users, with the two accounts picked by id.
-- 0300: the right to change Warsaw's members (Ryan, 2027-01-02). Off for everyone, then granted to two people.
-- See src/lib/warsawMembersAccess.ts for what it opens. It is separate from can_edit_memberships, the US grant.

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

update public.app_users set can_edit_warsaw_members = true
 where (is_admin = true and full_name = 'Ryan Mancuso')
    or (city_identifier = 'WAW' and full_name = 'João Francisco');

commit;

-- Should list exactly two people: Ryan Mancuso and João Francisco.
select full_name, city_identifier, can_edit_warsaw_members from public.app_users where can_edit_warsaw_members = true order by full_name;

-- To take it back from everyone:
--   update public.app_users set can_edit_warsaw_members = false where can_edit_warsaw_members = true;
