-- 0298: THE NUMBER ON EACH STAFF PHONE'S ICON (Ryan, 2027-01-01).
--
-- The staff app's icon shows how many chats are waiting on that person. A push carries the number, but nothing
-- lowered it afterwards: the silent correction compares the count with the number last on the phone, and the table
-- that was to hold that number (0289) was never applied. This keeps it on the phone's own row instead. Every
-- minute a phone whose number is not the count is sent the right one, with no sound and no banner (src/lib/appPush.ts
-- syncAppBadges). Null means not known yet: each phone is corrected once, silently, in the minute after this runs.
--
-- Adds two empty columns. No existing column or row value changes. Service role only, as the table already is.

alter table public.app_push_tokens
  add column if not exists badge    integer check (badge >= 0),
  add column if not exists badge_at timestamptz;

notify pgrst, 'reload schema';

-- VERDICT, one row. Expect columns = 2, and phones = the number of registered phones.
select (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'app_push_tokens' and column_name in ('badge', 'badge_at')) as columns,
       (select count(*) from public.app_push_tokens) as phones;

-- ROLLBACK (the silent correction then stops; pushes still carry the number):
--   alter table public.app_push_tokens drop column badge, drop column badge_at;
