-- 0277 — BOT QUESTIONS (Player Chats bot, part 3, Ryan 2026-11-29).
--
-- When the bot doesn't know a fact or a policy it asks Ryan instead of guessing: a row in
-- crm_bot_questions, nothing sent to the player. Ryan answers in the chat itself; with "Save as the bot's
-- answer" ticked, his reply also becomes a row in crm_bot_answers, which every later draft reads as
-- SAVED ANSWERS. If nobody answers by escalate_at (30 minutes from 9 AM to 9 PM Central, else 10 AM),
-- the bot sends the escalation line and the chat goes to Needs a person.
--
-- NO SECOND COPY OF THE PLAYER'S WORDS. A question points at the message it came from
-- (based_on_message_id); the page reads the text from crm_messages under crm_messages' own rules.
-- question / best_guess / checked are the bot's words, scrubbed of email and phone before insert.
--
-- TEACHING THE BOT IS A NEW RIGHT: can_teach_bot. A saved answer changes what the bot tells every player
-- from then on, so it follows the Phase 17 pattern: default off, granted to Ryan only, a service account
-- can never hold it (keyed on is_service_account, which 0116 set from EMAIL), read fresh on every request
-- (crmAuth reads app_users with select("*")), revoke with a WHERE.
--
-- Apply in the Supabase SQL editor. This lands BEFORE the code that reads it.

-- 1) THE RIGHT, default off for every row.
alter table public.app_users
  add column if not exists can_teach_bot boolean not null default false;

comment on column public.app_users.can_teach_bot is
  'TEACH THE BOT. Answer Player Chats bot questions and save, edit or delete the bot''s saved answers.
   A saved answer changes what the bot tells every player. Not implied by any other right.';

-- 2) The shared guard: 0195's body VERBATIM with ONE raise added. create or replace replaces the whole
--    body, and anything left out is deleted (0122 is the cautionary tale).
create or replace function public.app_users_edit_matches_guard()
returns trigger
language plpgsql
as $function$
begin
  if NEW.can_access_matchops = false then
    NEW.can_edit_matches := false;    -- cascade: no read => no write
    NEW.can_manage_players := false;  -- cascade: no read => no manage-players
    NEW.can_manage_promos := false;   -- cascade: no read => no manage-promos
    -- can_edit_credits is INTENTIONALLY absent: it is not a Match Ops power and does not
    -- follow Match Ops in either direction.
    -- can_edit_memberships is INTENTIONALLY absent for the same reason (0195).
    -- can_teach_bot is INTENTIONALLY absent too (0277): it is not a Match Ops power.
  end if;
  if NEW.can_edit_matches = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold EDIT MATCHES', NEW.email;
  end if;
  if NEW.can_manage_players = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold MANAGE PLAYERS', NEW.email;
  end if;
  if NEW.can_manage_promos = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold MANAGE PROMOS', NEW.email;
  end if;
  if NEW.can_edit_credits = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold EDIT CREDITS', NEW.email;
  end if;
  -- ADDED (0195). The sixth raise.
  if NEW.can_edit_memberships = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold EDIT MEMBERSHIPS', NEW.email;
  end if;
  -- ADDED (0277). The seventh raise.
  if NEW.can_teach_bot = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot hold TEACH THE BOT', NEW.email;
  end if;
  -- RESTORED (0141). Added by 0120, dropped by 0122's whole-body replacement.
  if NEW.is_city_manager = true and NEW.is_service_account = true then
    raise exception 'Service account (%) cannot be a CITY MANAGER', NEW.email;
  end if;
  -- NARROWED (0143). Fires ONLY on an actual demotion. TG_OP first: OLD is unassigned on INSERT
  -- and reading it there raises.
  if TG_OP = 'UPDATE'
     and OLD.is_city_manager = true
     and NEW.is_city_manager = false then
    NEW.city_identifier := null;      -- demoted: no tier => no lingering scope
  end if;
  return NEW;
end $function$;

-- 3) GRANT to Ryan only. The WHERE keys on the real holder's email and satisfies pg_safeupdate.
update public.app_users set can_teach_bot = true
  where email = 'rmancuso@playmatchday.com';

-- 4) THE BOT'S SAVED ANSWERS. Soft delete: a deleted answer stops reaching the bot at once and stays
--    readable for the record.
create table if not exists public.crm_bot_answers (
  id                  uuid primary key default gen_random_uuid(),
  question            text not null check (length(question) between 1 and 400),
  answer              text not null check (length(answer) between 1 and 2000),
  source_question_id  uuid,
  created_at          timestamptz not null default now(),
  created_by_user_id  uuid references public.app_users(id) on delete set null,
  updated_at          timestamptz not null default now(),
  updated_by_user_id  uuid references public.app_users(id) on delete set null,
  deleted_at          timestamptz,
  deleted_by_user_id  uuid references public.app_users(id) on delete set null
);
create index if not exists crm_bot_answers_live_idx on public.crm_bot_answers(created_at desc) where deleted_at is null;

-- 5) THE QUESTIONS.
--    open       waiting for Ryan; nothing has gone to the player
--    answered   a person replied in the chat (saved_answer_id says whether it was saved)
--    escalated  nobody answered by escalate_at: the escalation line went out (it can still be answered)
create table if not exists public.crm_bot_questions (
  id                   uuid primary key default gen_random_uuid(),
  thread_id            uuid not null references public.crm_threads(id) on delete cascade,
  draft_id             uuid references public.crm_ai_drafts(id) on delete set null,
  based_on_message_id  uuid not null references public.crm_messages(id) on delete cascade,
  question             text not null check (length(question) between 1 and 400),
  best_guess           text check (best_guess is null or length(best_guess) <= 600),
  checked              text check (checked is null or length(checked) <= 400),
  status               text not null default 'open' check (status in ('open', 'answered', 'escalated')),
  escalate_at          timestamptz not null,
  created_at           timestamptz not null default now(),
  answered_at          timestamptz,
  answered_by_user_id  uuid references public.app_users(id) on delete set null,
  sent_message_id      uuid references public.crm_messages(id) on delete set null,
  saved_answer_id      uuid references public.crm_bot_answers(id) on delete set null,
  escalated_at         timestamptz,
  escalation_note      text
);
-- One open question per chat: a second bot question on the same chat waits for the first.
create unique index if not exists crm_bot_questions_one_open on public.crm_bot_questions(thread_id) where status = 'open';
create index if not exists crm_bot_questions_status_idx on public.crm_bot_questions(status, created_at desc);
create index if not exists crm_bot_questions_thread_idx on public.crm_bot_questions(thread_id, created_at desc);

alter table public.crm_bot_answers
  drop constraint if exists crm_bot_answers_source_question_fk;
alter table public.crm_bot_answers
  add constraint crm_bot_answers_source_question_fk foreign key (source_question_id) references public.crm_bot_questions(id) on delete set null;

-- 6) RLS: read for admins and chat staff, the same rule as crm_ai_drafts. No write policies: only the
--    server routes write, with the service role, after checking can_teach_bot.
alter table public.crm_bot_answers enable row level security;
alter table public.crm_bot_questions enable row level security;
drop policy if exists crm_bot_answers_select on public.crm_bot_answers;
create policy crm_bot_answers_select on public.crm_bot_answers for select to authenticated
  using (exists (select 1 from public.app_users
    where lower(app_users.email) = lower(auth.jwt() ->> 'email')
      and (app_users.is_admin = true or app_users.can_access_chats = true)));
drop policy if exists crm_bot_questions_select on public.crm_bot_questions;
create policy crm_bot_questions_select on public.crm_bot_questions for select to authenticated
  using (exists (select 1 from public.app_users
    where lower(app_users.email) = lower(auth.jwt() ->> 'email')
      and (app_users.is_admin = true or app_users.can_access_chats = true)));

notify pgrst, 'reload schema';

-- ── VERDICT: ONE query, ONE row ────────────────────────────────────────────────────────────────
--   service_account_raises 7  (was 6; TEACH THE BOT is the seventh. Fewer means the replace dropped terms)
--   matchops_cascade 1 · demotion_guard 1 · reads_old 1 · city_manager_raise 1  (0143 and 0141 intact)
--   holders 1                 (Ryan and nobody else)
--   e2e_blocked 1             (the E2E row is still a service account)
--   tables 2 · one_open_index 1 · rls_on 2
select
  (length(p.prosrc) - length(replace(p.prosrc, 'is_service_account = true', ''))) / length('is_service_account = true') as service_account_raises,
  (p.prosrc like '%can_access_matchops = false%')::int as matchops_cascade,
  (p.prosrc like '%TG_OP = ''UPDATE''%')::int          as demotion_guard,
  (p.prosrc like '%OLD.is_city_manager%')::int         as reads_old,
  (p.prosrc like '%cannot be a CITY MANAGER%')::int    as city_manager_raise,
  (select count(*) from public.app_users where can_teach_bot = true) as holders,
  (select count(*) from public.app_users where email = 'clubhouse-e2e@playmatchday.com' and is_service_account = true) as e2e_blocked,
  (select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('crm_bot_answers', 'crm_bot_questions')) as tables,
  (select count(*) from pg_indexes where indexname = 'crm_bot_questions_one_open') as one_open_index,
  (select count(*) from pg_class where relname in ('crm_bot_answers', 'crm_bot_questions') and relrowsecurity) as rls_on
from pg_proc p
where p.proname = 'app_users_edit_matches_guard';

-- P0001 PROOF: run separately; it MUST raise 'Service account (clubhouse-e2e@playmatchday.com) cannot hold TEACH THE BOT'.
--   update public.app_users set can_teach_bot = true where email = 'clubhouse-e2e@playmatchday.com';

-- REVOKE (kill switch). The WHERE is REQUIRED (pg_safeupdate).
--   update public.app_users set can_teach_bot = false where can_teach_bot = true;
