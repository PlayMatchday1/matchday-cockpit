-- 0297 — RYAN'S PUSH COPIES, ONE SWITCH PER KIND (Ryan, 2026-12-31).
--
-- Ryan is copied on four kinds of staff push: a live match emergency, a hosting complaint, an ordinary chat
-- that needs a person, and a chat nobody has answered. Each copy has its own switch here. There is no control
-- for these in Clubhouse: they are changed by SQL, below. Bot questions are not a copy and always reach him.
-- All four start ON. The code treats a missing column as on, so nothing changes until this is applied and a
-- switch is turned off.
--
--   turn one off:  update public.crm_auto_send_config set copy_ryan_chat = false where id = true;
--   turn it on:    update public.crm_auto_send_config set copy_ryan_chat = true  where id = true;
--   the four:      copy_ryan_live, copy_ryan_hosting, copy_ryan_chat, copy_ryan_unanswered
--
-- While live_alert_audience is 'ryan' (0296), live emergencies and hosting complaints reach Ryan whatever
-- these say: that setting sends them to him alone.

alter table public.crm_auto_send_config
  add column if not exists copy_ryan_live       boolean not null default true,
  add column if not exists copy_ryan_hosting    boolean not null default true,
  add column if not exists copy_ryan_chat       boolean not null default true,
  add column if not exists copy_ryan_unanswered boolean not null default true;

notify pgrst, 'reload schema';

-- VERDICT, one row. Expect: t, t, t, t, and audience ryan.
select copy_ryan_live, copy_ryan_hosting, copy_ryan_chat, copy_ryan_unanswered, live_alert_audience from public.crm_auto_send_config;

-- ROLLBACK:
--   alter table public.crm_auto_send_config drop column copy_ryan_live, drop column copy_ryan_hosting,
--     drop column copy_ryan_chat, drop column copy_ryan_unanswered;
