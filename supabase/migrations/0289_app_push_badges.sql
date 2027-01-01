-- DO NOT APPLY. Never applied, and replaced by 0298, which keeps the number per phone instead of per person.
--
-- 0289: the badge each staff member's phone was last sent (Ryan, 2026-12-22).
-- The staff app's icon badge is the Needs a human count on that person's Chats screen. Every push
-- carries it, and the minute tick sends a silent badge-only push when the count is no longer the
-- number last sent (src/lib/appPush.ts syncAppBadges), so the icon goes down when a chat is answered
-- or closed and clears to 0. This table is that "number last sent". Service role only.
-- Undo: DROP TABLE public.app_push_badges;  (the sync then does nothing; pushes still carry the badge)

BEGIN;

CREATE TABLE IF NOT EXISTS public.app_push_badges (
  app_user_id  uuid        PRIMARY KEY REFERENCES public.app_users(id) ON DELETE CASCADE,
  badge        integer     NOT NULL CHECK (badge >= 0),
  sent_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_push_badges ENABLE ROW LEVEL SECURITY;

COMMIT;
