-- 0288 — OPS LEAD: ONE ACCESS LEVEL FOR ALL OF MATCH OPS (Ryan, 2026-12-22).
--
-- An Ops lead does everything in Ops: every page and every action under Match Ops (Daily Ops and Back
-- Office), in every city, the same as an admin there. Finance, Growth, Tech, Home, Org and User access
-- are not part of it. The app reads the level off the row (src/lib/opsLead.ts): an Ops lead's row
-- reads with every Ops box ticked, and every "admins only" inside Ops asks "an admin or an Ops lead".
--
-- WHAT THIS DOES
--   1. Adds app_users.is_ops_lead, off by default. No row changes.
--   2. A trigger keeps the level honest in the database: an Ops lead cannot be a service account, a
--      city manager or a city-confined account, and their Ops boxes are stored ticked, so the row
--      level security policies that read a box (chats, bot answers, activity) agree with the app and
--      unticking one box on User access cannot quietly take a page away.
--   3. Grants the level to Deonna Garcia. The only box this ticks on her row is TEACH THE BOT; she
--      holds the rest already.
--
-- The code is already live and does nothing until this runs. Run in the Supabase SQL Editor.

begin;

alter table public.app_users add column if not exists is_ops_lead boolean not null default false;
comment on column public.app_users.is_ops_lead is
  '0288: Ops lead. Everything under Match Ops, every city, as an admin there (src/lib/opsLead.ts). Not Finance, Growth, Tech, Home, Org or User access. Never a service account, a city manager or a city-confined account.';

create or replace function public.app_users_ops_lead_boxes()
returns trigger
language plpgsql
as $function$
begin
  if NEW.is_ops_lead = true then
    if NEW.is_service_account = true then
      raise exception 'Service account (%) cannot be an Ops lead', NEW.email;
    end if;
    if NEW.is_city_manager = true or coalesce(btrim(NEW.city_identifier), '') <> '' then
      raise exception 'An Ops lead (%) has no city. Clear the city, or turn Ops lead off', NEW.email;
    end if;
    NEW.can_access_matchops    := true;
    NEW.can_access_chats       := true;
    NEW.can_access_membership  := true;
    NEW.can_edit_matches       := true;
    NEW.can_manage_players     := true;
    NEW.can_manage_promos      := true;
    NEW.can_edit_credits       := true;
    NEW.can_edit_memberships   := true;
    NEW.can_send_messages      := true;
    NEW.can_view_activity      := true;
    NEW.can_change_manager_pay := true;
    NEW.can_teach_bot          := true;
  end if;
  return NEW;
end;
$function$;

drop trigger if exists app_users_ops_lead_boxes_trg on public.app_users;
create trigger app_users_ops_lead_boxes_trg
  before insert or update on public.app_users
  for each row execute function public.app_users_ops_lead_boxes();

-- The grant. One row, by email.
update public.app_users set is_ops_lead = true
  where lower(email) = 'dgarcia@playmatchday.com';

commit;

-- Check (expect has_column = 1, and one row: Deonna, every box true):
select
  (select count(*) from information_schema.columns where table_name = 'app_users' and column_name = 'is_ops_lead') as has_column;
select email, is_ops_lead, is_admin, city_identifier, can_access_matchops, can_access_chats, can_access_membership, can_edit_matches,
       can_manage_players, can_manage_promos, can_edit_credits, can_edit_memberships, can_send_messages, can_view_activity,
       can_change_manager_pay, can_teach_bot
  from public.app_users where is_ops_lead = true;

-- To take the level away again (the boxes stay as they are; untick any on User access):
--   update public.app_users set is_ops_lead = false where lower(email) = 'dgarcia@playmatchday.com';
