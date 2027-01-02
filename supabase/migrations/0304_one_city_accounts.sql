-- 0304: A ONE-CITY ACCOUNT READS NOTHING STRAIGHT FROM THE DATABASE, EXCEPT ITS OWN CITY'S CHATS (Ryan, 2027-01-02).
--
-- One-city accounts are the Warsaw accounts, the city managers and any staff member with a city on their row. Every page they
-- open gets its data through the server, which keeps to their city (scripts/direct-tables-test.ts checks the pages). The one
-- exception is Player Chats, where new messages arrive live: those are cut to the account's own city here, by the chat's city,
-- the same rule as lib/crmScope.ts. A chat with no city yet is not shown to them.
-- It only adds a condition, so nobody gains anything, and an account without a city is not affected.
-- UNDO: 0304_undo.sql.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '120s';
DO $$ BEGIN
  IF to_regprocedure('public.staff_may(text[])') IS NULL THEN RAISE EXCEPTION 'Run 0303 first. Nothing was changed.'; END IF;
  IF to_regprocedure('public.staff_city()') IS NOT NULL THEN RAISE EXCEPTION '0304 has already been run. Nothing was changed.'; END IF;
END $$;

-- The signed-in account's city; '?' for a city manager with none (matches no chat); null for everybody without a city.
CREATE FUNCTION public.staff_city() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(nullif(btrim(u.city_identifier), ''), CASE WHEN coalesce(u.is_city_manager, false) AND NOT coalesce(u.is_admin, false) THEN '?' END)
  FROM public.app_users u WHERE lower(btrim(u.email)) = lower(coalesce(auth.jwt() ->> 'email', '')) AND btrim(u.email) <> ''
  ORDER BY 1 NULLS LAST LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.staff_city() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_city() TO authenticated, service_role;

CREATE TEMP TABLE t ON COMMIT DROP AS
  SELECT c.oid::regclass::text AS name, c.relname::text AS bare FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
  WHERE p.polname = 'staff_only' AND c.relnamespace = 'public'::regnamespace;
DO $$
DECLARE x record; rule text;
BEGIN
  FOR x IN SELECT * FROM t LOOP
    rule := CASE x.bare
      WHEN 'crm_threads' THEN '(SELECT public.staff_city()) IS NULL OR city_code = (SELECT public.staff_city())'
      WHEN 'crm_messages' THEN '(SELECT public.staff_city()) IS NULL OR EXISTS (SELECT 1 FROM public.crm_threads th WHERE th.id = thread_id AND th.city_code = (SELECT public.staff_city()))'
      WHEN 'crm_thread_reads' THEN '(SELECT public.staff_city()) IS NULL OR EXISTS (SELECT 1 FROM public.crm_threads th WHERE th.id = thread_id AND th.city_code = (SELECT public.staff_city()))'
      ELSE '(SELECT public.staff_city()) IS NULL' END;
    EXECUTE format('CREATE POLICY own_city ON %s AS RESTRICTIVE FOR ALL TO authenticated USING (%s) WITH CHECK (%s)', x.name, rule, rule);
  END LOOP;
END $$;

-- The check, as every one-city account: no table but the chats shows a row, and no chat from another city does.
DO $$
DECLARE names text[]; who record; n text; hit boolean; bad text[] := '{}'; wrong int;
BEGIN
  SELECT array_agg(name) INTO names FROM t WHERE bare NOT IN ('crm_threads', 'crm_messages', 'crm_thread_reads');
  FOR who IN SELECT lower(btrim(email)) AS email, coalesce(nullif(btrim(city_identifier), ''), '?') AS city FROM public.app_users
    WHERE coalesce(btrim(email), '') <> '' AND (coalesce(btrim(city_identifier), '') <> '' OR (coalesce(is_city_manager, false) AND NOT coalesce(is_admin, false))) LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('email', who.email, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    FOREACH n IN ARRAY names LOOP EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', n) INTO hit; IF hit THEN bad := bad || (who.email || ' ' || n); END IF; END LOOP;
    EXECUTE 'SELECT count(*) FROM public.crm_threads WHERE city_code IS DISTINCT FROM $1' INTO wrong USING who.city;
    IF wrong > 0 THEN bad := bad || (who.email || ' ' || wrong || ' chats from elsewhere'); END IF;
    RESET ROLE;
  END LOOP;
  PERFORM set_config('request.jwt.claims', '', true);
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'A one-city account still reads: %. Nothing was changed.', array_to_string(bad, ', '); END IF;
END $$;

SELECT (SELECT count(*) FROM t) AS tables_with_the_city_rule,
  (SELECT count(*) FROM public.app_users WHERE coalesce(btrim(city_identifier), '') <> '' OR (coalesce(is_city_manager, false) AND NOT coalesce(is_admin, false))) AS one_city_accounts_checked;
COMMIT;
