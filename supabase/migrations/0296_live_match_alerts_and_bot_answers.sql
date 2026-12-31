-- 0296 — LIVE MATCH ALERTS, AND ANSWERING THE BOT ON THE BOT QUESTIONS PAGE (Ryan, 2026-12-30).
--
-- 1) A SECOND QUESTION ON A CHAT IS RECORDED. 0277 allowed one open question per chat and the tick
--    dropped the second without a word. The index goes; one open question per PLAYER MESSAGE stays, so a
--    retry of the same message cannot make two.
-- 2) QUESTIONS CAN BE CLOSED WITHOUT A REPLY IN THE CHAT. Two new statuses: not_needed (closed, the bot
--    was taught nothing) and expired (about one match, and that match is over). group_id ties questions
--    that ask the same thing: it is the id of the first question of the group. match_id and
--    match_ends_at are set only on a question about one match; the tick expires it after that instant.
--    NOTHING HERE TOUCHES AN EXISTING ROW: the 23 open questions stay open, with no group and no match.
-- 3) LIVE MATCH ALERTS. A player writing in about lights off, no host, a locked gate, a closed road or
--    "is it cancelled", from 2 hours before kickoff until the match ends, is not a bot question. One alert
--    per match (crm_live_alerts), one report per player message (crm_live_alert_reports). NO SECOND COPY
--    OF THE PLAYER'S WORDS: a report points at the message. pushes is the list of pushes sent for the
--    alert (who, when, whether a device took it); push_count is the claim, so two ticks cannot send the
--    same step twice.
--
-- Apply in the Supabase SQL editor. The code reads these with care: before this is applied the page
-- works as it did, a second question is still dropped (and now logged), and no live alert is raised.

begin;

-- 1) one open question per player message, any number per chat
drop index if exists public.crm_bot_questions_one_open;
create unique index if not exists crm_bot_questions_one_open_per_message
  on public.crm_bot_questions(based_on_message_id) where status = 'open';

-- 2) closing without a chat reply, groups, and questions about one match
alter table public.crm_bot_questions drop constraint if exists crm_bot_questions_status_check;
alter table public.crm_bot_questions add constraint crm_bot_questions_status_check
  check (status in ('open', 'answered', 'escalated', 'not_needed', 'expired'));
alter table public.crm_bot_questions
  add column if not exists group_id          uuid,
  add column if not exists group_checked_at  timestamptz,
  add column if not exists match_id          bigint,
  add column if not exists match_ends_at     timestamptz,
  add column if not exists closed_at         timestamptz,
  add column if not exists closed_by_user_id uuid references public.app_users(id) on delete set null;
create index if not exists crm_bot_questions_group_idx on public.crm_bot_questions(group_id) where group_id is not null;

-- 3) live match alerts
create table if not exists public.crm_live_alerts (
  id            uuid primary key default gen_random_uuid(),
  env           text not null default 'production' check (env in ('production', 'staging')),
  match_id      bigint not null,
  field_title   text,
  city_code     text,
  starts_at     timestamptz not null,   -- a true instant (mdapi_matches.start_date_utc)
  ends_at       timestamptz not null,   -- a true instant (mdapi_matches.end_date_utc)
  start_wall    text not null,          -- the kickoff as the field's clock reads it, "7:00 PM"
  kind          text not null check (kind in ('lights', 'no_host', 'gate', 'road', 'cancelled')),
  created_at    timestamptz not null default now(),
  push_count    integer not null default 0,
  pushes        jsonb not null default '[]'::jsonb,
  closed_at     timestamptz,
  closed_reason text,
  unique (env, match_id)
);
create index if not exists crm_live_alerts_open_idx on public.crm_live_alerts(ends_at) where closed_at is null;

create table if not exists public.crm_live_alert_reports (
  id          uuid primary key default gen_random_uuid(),
  alert_id    uuid not null references public.crm_live_alerts(id) on delete cascade,
  thread_id   uuid not null references public.crm_threads(id) on delete cascade,
  message_id  uuid not null unique references public.crm_messages(id) on delete cascade,
  kind        text not null check (kind in ('lights', 'no_host', 'gate', 'road', 'cancelled')),
  created_at  timestamptz not null default now()
);
create index if not exists crm_live_alert_reports_alert_idx on public.crm_live_alert_reports(alert_id);
create index if not exists crm_live_alert_reports_thread_idx on public.crm_live_alert_reports(thread_id);

-- 4) WHO LIVE ALERTS GO TO. 'ryan' (the default, and what every row starts on): every live alert push goes
--    to Ryan alone, still starting with the name of the person who would have got it. 'everyone': they go
--    to the people named. There is no control for this in Clubhouse; it is changed here, by SQL:
--      update public.crm_auto_send_config set live_alert_audience = 'everyone' where id = true;
--      update public.crm_auto_send_config set live_alert_audience = 'ryan'     where id = true;
alter table public.crm_auto_send_config
  add column if not exists live_alert_audience text not null default 'ryan' check (live_alert_audience in ('ryan', 'everyone'));

-- RLS: read for admins and chat staff, the same rule as crm_bot_questions. No write policies: only the
-- server writes, with the service role.
alter table public.crm_live_alerts enable row level security;
alter table public.crm_live_alert_reports enable row level security;
drop policy if exists crm_live_alerts_select on public.crm_live_alerts;
create policy crm_live_alerts_select on public.crm_live_alerts for select to authenticated
  using (exists (select 1 from public.app_users
    where lower(app_users.email) = lower(auth.jwt() ->> 'email')
      and (app_users.is_admin = true or app_users.can_access_chats = true)));
drop policy if exists crm_live_alert_reports_select on public.crm_live_alert_reports;
create policy crm_live_alert_reports_select on public.crm_live_alert_reports for select to authenticated
  using (exists (select 1 from public.app_users
    where lower(app_users.email) = lower(auth.jwt() ->> 'email')
      and (app_users.is_admin = true or app_users.can_access_chats = true)));

commit;

notify pgrst, 'reload schema';

-- ── VERDICT: ONE query, ONE row ────────────────────────────────────────────────────────────────
--   old_index 0 · per_message_index 1 · statuses 5 · new_columns 6 · tables 2 · rls_on 2 · audience ryan
--   open_questions: the same number as before this ran (23 on 2026-12-30)
select
  (select count(*) from pg_indexes where indexname = 'crm_bot_questions_one_open') as old_index,
  (select count(*) from pg_indexes where indexname = 'crm_bot_questions_one_open_per_message') as per_message_index,
  (select count(*) from unnest(array['open', 'answered', 'escalated', 'not_needed', 'expired']) s
     where pg_get_constraintdef((select oid from pg_constraint where conname = 'crm_bot_questions_status_check')) like '%' || s || '%') as statuses,
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'crm_bot_questions'
     and column_name in ('group_id', 'group_checked_at', 'match_id', 'match_ends_at', 'closed_at', 'closed_by_user_id')) as new_columns,
  (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('crm_live_alerts', 'crm_live_alert_reports')) as tables,
  (select count(*) from pg_class where relname in ('crm_live_alerts', 'crm_live_alert_reports') and relrowsecurity) as rls_on,
  (select live_alert_audience from public.crm_auto_send_config limit 1) as audience,
  (select count(*) from public.crm_bot_questions where status in ('open', 'escalated') and answered_at is null) as open_questions;

-- ROLLBACK (only while no question holds a new status and no alert matters):
--   drop table public.crm_live_alert_reports; drop table public.crm_live_alerts;
--   alter table public.crm_auto_send_config drop column live_alert_audience;
--   drop index public.crm_bot_questions_one_open_per_message;
--   alter table public.crm_bot_questions drop column group_id, drop column group_checked_at, drop column match_id,
--     drop column match_ends_at, drop column closed_at, drop column closed_by_user_id;
