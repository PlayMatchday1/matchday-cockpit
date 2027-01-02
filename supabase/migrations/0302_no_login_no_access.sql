-- 0302: WITHOUT A LOGIN, NOTHING IN THE DATABASE CAN BE READ, CHANGED OR CALLED (Ryan, 2027-01-02).
--
-- The public key is in every browser that opens the site, so anything it could reach was open to anyone. It could read and
-- change app_downloads, player_finder_refresh and growth_downloads_month_ios, read every enabled partner's dashboard row and
-- payments, and mark any partner's payment as disputed. Nothing needs any of it: a partner's page is built on the server from
-- the code in their own link, sign-in is Supabase Auth (not a table), and the staff app only talks to the Clubhouse server.
--
-- It changes only what works WITHOUT a login. Signed-in staff and the server keep exactly what they have; the script checks
-- that itself and cancels everything if it is not so. What it takes away is saved first, line by line, for the undo.
--
-- UNDO: 0302_undo.sql.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.access_undo (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, step text NOT NULL, statement text NOT NULL, saved_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.access_undo ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.access_undo FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.access_undo TO service_role;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0302') THEN RAISE EXCEPTION '0302 has already been run. Nothing was changed.'; END IF; END $$;

-- What is there now: our own tables, views, sequences and functions (an add-on's own functions are left alone).
CREATE TEMP TABLE rel ON COMMIT DROP AS
  SELECT c.oid, c.relkind, c.oid::regclass::text AS name, CASE c.relkind WHEN 'S' THEN 'SEQUENCE ' ELSE 'TABLE ' END AS word, c.relacl
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f','S') AND c.relname <> 'access_undo'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');
CREATE TEMP TABLE fn ON COMMIT DROP AS
  SELECT p.oid, p.oid::regprocedure::text AS name, p.proacl FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e');
-- Who else must come out of this exactly as they went in.
CREATE TEMP TABLE others ON COMMIT DROP AS
  SELECT rolname::text AS role FROM pg_roles WHERE rolname IN ('authenticated','service_role','supabase_auth_admin','supabase_storage_admin','supabase_realtime_admin');
CREATE TEMP TABLE before_rel ON COMMIT DROP AS
  SELECT o.role, r.oid, v.p FROM others o, rel r, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) v(p) WHERE r.relkind <> 'S' AND has_table_privilege(o.role, r.oid, v.p);
CREATE TEMP TABLE before_seq ON COMMIT DROP AS
  SELECT o.role, r.oid, v.p FROM others o, rel r, unnest(ARRAY['USAGE','SELECT','UPDATE']) v(p) WHERE r.relkind = 'S' AND has_sequence_privilege(o.role, r.oid, v.p);
CREATE TEMP TABLE before_fn ON COMMIT DROP AS SELECT o.role, f.oid FROM others o, fn f WHERE has_function_privilege(o.role, f.oid, 'EXECUTE');

-- 1. Save what is about to go. Grantee 0 is "everyone".
INSERT INTO public.access_undo (step, statement)
  SELECT '0302', format('GRANT %s ON %s%s TO %s', a.privilege_type, r.word, r.name, CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE 'anon' END)
  FROM rel r, aclexplode(r.relacl) a WHERE a.grantee IN (0, 'anon'::regrole) ORDER BY r.name, a.privilege_type;
INSERT INTO public.access_undo (step, statement)
  SELECT '0302', format('GRANT %s (%I) ON TABLE %s TO %s', a.privilege_type, t.attname, r.name, CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE 'anon' END)
  FROM rel r JOIN pg_attribute t ON t.attrelid = r.oid AND t.attnum > 0 AND NOT t.attisdropped, aclexplode(t.attacl) a WHERE a.grantee IN (0, 'anon'::regrole) ORDER BY r.name, t.attname;
INSERT INTO public.access_undo (step, statement)
  SELECT '0302', format('GRANT EXECUTE ON FUNCTION %s TO %s', f.name, CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE 'anon' END)
  FROM fn f JOIN pg_proc p ON p.oid = f.oid, aclexplode(coalesce(f.proacl, acldefault('f', p.proowner))) a WHERE a.grantee IN (0, 'anon'::regrole) ORDER BY f.name;
INSERT INTO public.access_undo (step, statement)
  SELECT '0302', format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO anon%s%s', policyname, schemaname, tablename, permissive, cmd,
    coalesce(' USING (' || qual || ')', ''), coalesce(' WITH CHECK (' || with_check || ')', ''))
  FROM pg_policies WHERE schemaname = 'public' AND roles = '{anon}'::name[] ORDER BY tablename, policyname;

-- 2. Staff and the server get in their own name whatever they only had through "everyone", then "everyone" and "no login" go.
DO $$
DECLARE x record;
BEGIN
  FOR x IN SELECT o.role, r.word, r.name, a.privilege_type AS p FROM others o, rel r, aclexplode(r.relacl) a WHERE a.grantee = 0 LOOP
    EXECUTE format('GRANT %s ON %s%s TO %I', x.p, x.word, x.name, x.role); END LOOP;
  FOR x IN SELECT b.role, f.name FROM before_fn b JOIN fn f USING (oid) WHERE has_function_privilege('anon', f.oid, 'EXECUTE') LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', x.name, x.role); END LOOP;
  FOR x IN SELECT word, name FROM rel LOOP EXECUTE format('REVOKE ALL ON %s%s FROM PUBLIC, anon', x.word, x.name); END LOOP;
  FOR x IN SELECT name FROM fn LOOP EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', x.name); END LOOP;
  FOR x IN SELECT policyname, tablename FROM pg_policies WHERE schemaname = 'public' AND roles = '{anon}'::name[] LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', x.policyname, x.tablename); END LOOP;
END $$;

-- 3. The next table or function somebody adds starts closed too.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;

-- 4. The check. Any surprise cancels everything above.
DO $$
DECLARE n_open int; n_lost int; names text;
BEGIN
  SELECT count(*), string_agg(DISTINCT name, ', ') INTO n_open, names FROM (
    SELECT r.name FROM rel r, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) v(p) WHERE r.relkind <> 'S' AND (has_table_privilege('anon', r.oid, v.p) OR (v.p <> 'DELETE' AND has_any_column_privilege('anon', r.oid, v.p)))
    UNION SELECT f.name FROM fn f WHERE has_function_privilege('anon', f.oid, 'EXECUTE')) z;
  IF n_open > 0 THEN RAISE EXCEPTION 'Still open without a login: %. Nothing was changed.', names; END IF;
  SELECT (SELECT count(*) FROM before_rel b WHERE NOT has_table_privilege(b.role, b.oid, b.p)) + (SELECT count(*) FROM before_seq b WHERE NOT has_sequence_privilege(b.role, b.oid, b.p))
       + (SELECT count(*) FROM before_fn b WHERE NOT has_function_privilege(b.role, b.oid, 'EXECUTE')) INTO n_lost;
  IF n_lost > 0 THEN RAISE EXCEPTION 'Staff or the server would have lost % rights. Nothing was changed.', n_lost; END IF;
END $$;

SELECT (SELECT count(*) FROM public.access_undo WHERE step = '0302') AS saved_for_undo,
       (SELECT count(*) FROM rel WHERE relkind <> 'S' AND has_table_privilege('anon', oid, 'SELECT')) AS tables_open_without_login,
       (SELECT count(*) FROM fn WHERE has_function_privilege('anon', oid, 'EXECUTE')) AS functions_open_without_login,
       (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND roles = '{anon}'::name[]) AS no_login_rules_left;
COMMIT;
