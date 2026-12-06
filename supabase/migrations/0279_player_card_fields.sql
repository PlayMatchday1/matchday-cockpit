-- 0279: PLAYER CARD FIELDS IN THE MIRROR, AND THE CLUB LIST (Ryan, 2026-12-06).
--
-- Apply via Supabase Dashboard, SQL Editor. One transaction.
--
-- WHY. The Player Profiles page (Player Lifecycle) counts what players picked on their 1.91 Player Card:
-- match formats, nation and supported club, by account city. The backend hotfix
-- hotfix/admin-players-card-fields adds nationCode, clubId, noClub and preferredMatchFormats to every
-- GET /admin/players row. Every Clubhouse writer of a full mdapi_users row maps from that list
-- (mdapiUsersSync.mapRow: the hourly signup sync, the 3 AM full pass, /api/sync/users-full), so the
-- columns fill on the first full pass after the hotfix is live.
--
-- NULL MEANS "NOT READ FROM THE BACKEND YET", NOT "NOT PICKED". No defaults, on purpose:
--   preferred_match_formats  NULL = the row carried no such key; '{}' = read, and the player picked none
--   no_club                  NULL = not read; false = read, not "No club"; true = "No club, I just play"
--   nation_code, club_id     NULL is ambiguous on its own; read it together with preferred_match_formats
-- The page shows "Waiting on backend data" until the last complete full pass wrote card fields.
--
-- mdapi_clubs: the club list from GET /admin/clubs (560 clubs on 2026-12-06, 50 a page), filled by the
-- night pass at 08:10 UTC. Names only: no colours, no aliases. Service role only, like every table the
-- server reads for a page; the browser never queries it.
--
-- fin_sync_log gains the source 'mdapi-clubs'. A source missing from the CHECK allowlist makes the log
-- insert fail silently, so the constraint lands before the code (the 0273 pattern: read the live
-- definition and append, never retype the list).

BEGIN;

ALTER TABLE public.mdapi_users
  ADD COLUMN IF NOT EXISTS nation_code             varchar(3),
  ADD COLUMN IF NOT EXISTS club_id                 integer,
  ADD COLUMN IF NOT EXISTS no_club                 boolean,
  ADD COLUMN IF NOT EXISTS preferred_match_formats text[];

CREATE TABLE IF NOT EXISTS public.mdapi_clubs (
  id            integer     PRIMARY KEY,           -- the backend's clubs.id
  name          text        NOT NULL,
  short_name    text,
  country       text,
  country_code  text,
  league        text,
  is_active     boolean     NOT NULL DEFAULT true,
  synced_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.mdapi_clubs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mdapi_clubs FROM anon, authenticated;
GRANT ALL ON public.mdapi_clubs TO service_role;

DO $$
DECLARE d text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO d FROM pg_constraint
   WHERE conname = 'fin_sync_log_source_check' AND conrelid = 'public.fin_sync_log'::regclass;
  IF d IS NULL THEN RAISE EXCEPTION 'fin_sync_log_source_check not found'; END IF;
  IF d NOT LIKE '%''mdapi-clubs''%' THEN
    d := replace(d, ']))', ', ''mdapi-clubs''::text]))');
    IF d NOT LIKE '%''mdapi-clubs''%' THEN RAISE EXCEPTION 'unexpected constraint shape: %', d; END IF;
    EXECUTE 'ALTER TABLE public.fin_sync_log DROP CONSTRAINT fin_sync_log_source_check';
    EXECUTE 'ALTER TABLE public.fin_sync_log ADD CONSTRAINT fin_sync_log_source_check ' || d;
  END IF;
END $$;

COMMIT;

-- READ-BACK. Expect four rows from the first query, mdapi_clubs = 0 rows, and sources_ok = true.
SELECT column_name, data_type FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'mdapi_users'
   AND column_name IN ('nation_code', 'club_id', 'no_club', 'preferred_match_formats') ORDER BY 1;
SELECT count(*) AS mdapi_clubs FROM public.mdapi_clubs;
SELECT pg_get_constraintdef(oid) LIKE '%''mdapi-clubs''%' AS sources_ok
  FROM pg_constraint WHERE conname = 'fin_sync_log_source_check';
