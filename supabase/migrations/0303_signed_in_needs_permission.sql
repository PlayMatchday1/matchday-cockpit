-- 0303: A SIGN-IN READS AND CHANGES NOTHING UNLESS IT IS ACTIVE STAFF WITH THE PAGE'S PERMISSION (Ryan, 2027-01-02).
--
-- Until now most tables said "any signed-in account, everything". After this:
--   1. The tables a page reads straight from the browser (the list below) need one of the permissions that open those
--      pages. Admins have them all. scripts/direct-tables-test.ts checks the list against the code.
--   2. Every other table, view and function: no direct use by a sign-in at all. Pages reach those through the server.
--   3. A table or function added later starts closed.
-- It only ever adds a condition on top of today's rules, so nobody gains anything. Your own staff row stays readable
-- (0301): that is how signing in works. The server and the nightly jobs are not touched.
--
-- Run 0302 first, and only after the release of 2027-01-02 named in the message with this file is live.
-- The script tries the result as a stranger and as every staff member, and cancels itself on any surprise.
-- UNDO: 0303_undo.sql.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '120s';

DO $$ BEGIN
  IF to_regclass('public.access_undo') IS NULL THEN RAISE EXCEPTION 'Run 0302 first. Nothing was changed.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0302') THEN RAISE EXCEPTION 'Run 0302 first. Nothing was changed.'; END IF;
  IF EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0303') THEN RAISE EXCEPTION '0303 has already been run. Nothing was changed.'; END IF;
  IF NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role') THEN RAISE EXCEPTION 'The server role does not pass row rules. Nothing was changed.'; END IF;
END $$;

-- WHO HOLDS WHAT, as lib/capabilities.ts says it: an admin, or a ticked box; an Ops lead holds the Ops boxes. A machine
-- account holds nothing. Read fresh from app_users every time.
CREATE OR REPLACE FUNCTION public.staff_may(caps text[]) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.app_users u, LATERAL to_jsonb(u) j
    WHERE lower(btrim(u.email)) = lower(coalesce(auth.jwt() ->> 'email', '')) AND btrim(u.email) <> ''
      AND coalesce(j ->> 'is_service_account', 'false') <> 'true' AND lower(btrim(u.email)) <> 'clubhouse-e2e@playmatchday.com'
      AND (j ->> 'is_admin' = 'true'
        OR EXISTS (SELECT 1 FROM unnest(caps) c WHERE j ->> ('can_access_' || c) = 'true')
        OR (j ->> 'is_ops_lead' = 'true' AND caps && ARRAY['matchops','chats','membership']
            AND coalesce(j ->> 'is_city_manager', 'false') <> 'true' AND btrim(coalesce(j ->> 'city_identifier', '')) = '')));
$$;
REVOKE ALL ON FUNCTION public.staff_may(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_may(text[]) TO authenticated, service_role;

-- THE LIST. Table, then the permissions that open a page reading it. One of them is enough.
CREATE TEMP TABLE keep (name text PRIMARY KEY, caps text[]) ON COMMIT DROP;
INSERT INTO keep VALUES
  ('app_settings', '{growth,home}'),
  ('city_manager_check_ins', '{finance,matchops}'),
  ('cm_action_items', '{matchops}'),
  ('cm_action_updates', '{matchops}'),
  ('crm_assignment_log', '{chats}'),
  ('crm_messages', '{chats}'),
  ('crm_thread_reads', '{chats}'),
  ('crm_threads', '{chats}'),
  ('doc_sections', '{tech}'),
  ('docs', '{tech}'),
  ('field_goal_actions', '{growth}'),
  ('field_goal_plan', '{growth}'),
  ('field_goal_rows', '{growth}'),
  ('field_goal_targets', '{growth}'),
  ('field_launch_tasks', '{growth}'),
  ('fin_change_log', '{finance}'),
  ('fin_config', '{finance}'),
  ('fin_expenses', '{finance}'),
  ('fin_manager_pay', '{finance}'),
  ('fin_member_spots', '{finance}'),
  ('fin_pricing', '{finance}'),
  ('fin_revenue', '{finance,tech}'),
  ('fin_sync_log', '{finance,lifecycle,membership,tech}'),
  ('fin_txn', '{finance}'),
  ('fin_txn_daily', '{finance}'),
  ('fin_venue_aliases', '{finance}'),
  ('fin_venue_cost_overrides', '{finance}'),
  ('fin_venue_fields', '{finance}'),
  ('fin_venues', '{finance,growth}'),
  ('goal_comments', '{home,lifecycle}'),
  ('goal_progress_history', '{home,lifecycle}'),
  ('goals', '{home,lifecycle}'),
  ('growth_cities', '{growth}'),
  ('kanban_cards', '{growth,tech}'),
  ('kanban_checklist_items', '{growth,tech}'),
  ('kanban_releases', '{tech}'),
  ('mdapi_match_players', '{finance,lifecycle}'),
  ('mdapi_matches', '{finance,lifecycle}'),
  ('mdapi_promocodes', '{finance,lifecycle}'),
  ('mdapi_reviews', '{finance,lifecycle}'),
  ('mdapi_subscription_stripe_end', '{finance,lifecycle}'),
  ('mdapi_subscriptions', '{finance,lifecycle,membership}'),
  ('opex_projections', '{finance}'),
  ('org_groups', '{home,lifecycle}'),
  ('org_people', '{home,lifecycle}'),
  ('paid_member_subscription', '{finance}'),
  ('partner_dashboards', '{finance,tech}'),
  ('partner_match_rental_overrides', '{finance}'),
  ('partner_weekly_payments', '{finance}'),
  ('pd_assignments', '{home}'),
  ('plan_cities', '{growth}'),
  ('plan_hires', '{growth}');
-- The database functions a page calls itself. They run with the caller's own rights, so the list above decides.
CREATE TEMP TABLE keep_fn (name text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO keep_fn VALUES ('fin_txn_sums'), ('fin_txn_match_sums'), ('fin_member_spots_by_venue_month'), ('ops_plan_add_city'), ('ops_plan_add_field'), ('ops_plan_link_venue'), ('staff_may');

CREATE TEMP TABLE rel ON COMMIT DROP AS
  SELECT c.oid, c.relkind, c.relname::text AS bare, c.oid::regclass::text AS name, CASE c.relkind WHEN 'S' THEN 'SEQUENCE ' ELSE 'TABLE ' END AS word, c.relacl, c.relrowsecurity AS rls, k.caps,
    (k.name IS NOT NULL OR (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid JOIN keep kt ON kt.name = t.relname
       WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i')))) AS stays
  FROM pg_class c LEFT JOIN keep k ON k.name = c.relname
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f','S') AND c.relname NOT IN ('access_undo', 'app_users')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e');
CREATE TEMP TABLE fn ON COMMIT DROP AS
  SELECT p.oid, p.proname::text AS bare, p.oid::regprocedure::text AS name, p.prosecdef AS as_owner, p.prosrc, p.prorettype = 'trigger'::regtype AS trg, false AS stays
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p','w')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e');
-- A function stays if a page calls it, a row rule, default or check on a kept table uses it, or a function that stays calls it.
UPDATE fn SET stays = true WHERE bare IN (SELECT name FROM keep_fn) OR oid IN (
  SELECT d.refobjid FROM pg_depend d WHERE d.refclassid = 'pg_proc'::regclass AND (
    (d.classid = 'pg_policy'::regclass AND d.objid IN (SELECT p.oid FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid LEFT JOIN rel r ON r.oid = p.polrelid WHERE r.stays OR c.relname = 'app_users' OR c.relnamespace <> 'public'::regnamespace))
    OR (d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT a.oid FROM pg_attrdef a JOIN rel r ON r.oid = a.adrelid WHERE r.stays))
    OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k JOIN rel r ON r.oid = k.conrelid WHERE r.stays))));
UPDATE fn SET stays = true WHERE NOT stays AND EXISTS (SELECT 1 FROM fn f WHERE NOT f.as_owner AND f.prosrc ~ ('\m' || fn.bare || '\M') AND (
  f.stays OR f.oid IN (SELECT t.tgfoid FROM pg_trigger t JOIN rel r ON r.oid = t.tgrelid WHERE r.stays AND NOT t.tgisinternal)));

-- Anything this would break without saying so stops it here.
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(bare, ', ') INTO bad FROM rel WHERE caps IS NOT NULL AND relkind <> 'r' AND relkind <> 'p'
    AND NOT (relkind = 'v' AND EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = rel.oid AND coalesce(array_to_string(c.reloptions, ','), '') ~* 'security_invoker=(true|on|1)'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'On the list but a view that ignores row rules: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(DISTINCT x.bare || ' (used by the rule on ' || c.relname || ')', ', ') INTO bad FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid LEFT JOIN rel r ON r.oid = p.polrelid
    JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid AND d.refclassid = 'pg_class'::regclass JOIN rel x ON x.oid = d.refobjid
    WHERE (r.stays OR c.relname = 'app_users' OR c.relnamespace <> 'public'::regnamespace) AND NOT x.stays;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A rule that stays reads a table that closes: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(DISTINCT x.bare || ' (trigger on ' || r.bare || ')', ', ') INTO bad FROM pg_trigger t JOIN rel r ON r.oid = t.tgrelid AND r.stays JOIN fn f ON f.oid = t.tgfoid AND NOT f.as_owner
    JOIN rel x ON NOT x.stays AND x.relkind <> 'S' AND f.prosrc ~ ('\m' || x.bare || '\M') WHERE NOT t.tgisinternal;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A save would touch a table that closes: %. Nothing was changed.', bad; END IF;
END $$;

-- What each staff member can see in each listed table now (does at least one row show?), to compare at the end.
CREATE TEMP TABLE seen (stage text, who text, name text, ok boolean) ON COMMIT DROP;
CREATE FUNCTION pg_temp.look(stage text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE names text[]; emails text[]; e text; n text; hit boolean; out_who text[] := '{}'; out_name text[] := '{}'; out_ok boolean[] := '{}';
BEGIN
  SELECT array_agg(name ORDER BY name) INTO names FROM rel WHERE caps IS NOT NULL;
  SELECT array_agg(email ORDER BY email) || 'nobody@example.invalid'::text INTO emails FROM public.app_users WHERE coalesce(btrim(email), '') <> '';
  FOREACH e IN ARRAY emails LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('email', lower(btrim(e)), 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    FOREACH n IN ARRAY names LOOP
      BEGIN EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', n) INTO hit; EXCEPTION WHEN insufficient_privilege THEN hit := false; END;
      out_who := out_who || e; out_name := out_name || n; out_ok := out_ok || hit;
    END LOOP;
    RESET ROLE;
  END LOOP;
  PERFORM set_config('request.jwt.claims', '', true);
  INSERT INTO seen SELECT stage, w, t, o FROM unnest(out_who, out_name, out_ok) u(w, t, o);
END $$;
SELECT pg_temp.look('before');

-- 1. Save the way back.
INSERT INTO public.access_undo (step, statement)
  SELECT '0303', format('GRANT %s ON %s%s TO authenticated', a.privilege_type, r.word, r.name) FROM rel r, aclexplode(r.relacl) a WHERE NOT r.stays AND a.grantee = 'authenticated'::regrole ORDER BY r.name;
INSERT INTO public.access_undo (step, statement)
  SELECT '0303', format('GRANT %s (%I) ON TABLE %s TO authenticated', a.privilege_type, t.attname, r.name) FROM rel r JOIN pg_attribute t ON t.attrelid = r.oid AND t.attnum > 0 AND NOT t.attisdropped, aclexplode(t.attacl) a WHERE NOT r.stays AND a.grantee = 'authenticated'::regrole;
INSERT INTO public.access_undo (step, statement)
  SELECT '0303', format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.name) FROM fn f JOIN pg_proc p ON p.oid = f.oid, aclexplode(p.proacl) a WHERE NOT f.stays AND a.grantee = 'authenticated'::regrole ORDER BY f.name;
INSERT INTO public.access_undo (step, statement) SELECT '0303', format('DROP POLICY IF EXISTS staff_only ON %s', name) FROM rel WHERE caps IS NOT NULL AND relkind <> 'v';
INSERT INTO public.access_undo (step, statement) SELECT '0303', format('ALTER TABLE %s DISABLE ROW LEVEL SECURITY', name) FROM rel WHERE caps IS NOT NULL AND relkind <> 'v' AND NOT rls;
INSERT INTO public.access_undo (step, statement) SELECT '0303', format('DROP POLICY IF EXISTS was_open ON %s', name) FROM rel WHERE caps IS NOT NULL AND relkind <> 'v' AND NOT rls;

-- 2. Close what no page reads; put the condition on what pages do read.
DO $$
DECLARE x record;
BEGIN
  FOR x IN SELECT word, name FROM rel WHERE NOT stays LOOP EXECUTE format('REVOKE ALL ON %s%s FROM authenticated', x.word, x.name); END LOOP;
  FOR x IN SELECT name FROM fn WHERE NOT stays LOOP EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM authenticated', x.name); END LOOP;
  FOR x IN SELECT name, caps, rls FROM rel WHERE caps IS NOT NULL AND relkind <> 'v' LOOP
    IF NOT x.rls THEN
      EXECUTE format('CREATE POLICY was_open ON %s FOR ALL TO authenticated USING (true) WITH CHECK (true)', x.name);
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', x.name);
    END IF;
    EXECUTE format('CREATE POLICY staff_only ON %s AS RESTRICTIVE FOR ALL TO authenticated USING ((SELECT public.staff_may(%L::text[]))) WITH CHECK ((SELECT public.staff_may(%L::text[])))', x.name, x.caps, x.caps);
  END LOOP;
END $$;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM authenticated;

-- 3. The check, as a stranger and as every staff member. Any surprise cancels everything above.
SELECT pg_temp.look('after');
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(name, ', ') INTO bad FROM seen WHERE stage = 'after' AND who = 'nobody@example.invalid' AND ok;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A stranger with a sign-in still reads: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(DISTINCT a.who || ' ' || a.name, ', ') INTO bad FROM seen a JOIN seen b ON b.stage = 'before' AND b.who = a.who AND b.name = a.name WHERE a.stage = 'after' AND a.ok AND NOT b.ok;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Somebody gained access: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(DISTINCT a.who || ' ' || a.name, ', ') INTO bad FROM seen a JOIN seen b ON b.stage = 'before' AND b.who = a.who AND b.name = a.name JOIN public.app_users u ON u.email = a.who
    WHERE a.stage = 'after' AND NOT a.ok AND b.ok AND u.is_admin AND coalesce((to_jsonb(u) ->> 'is_service_account'), 'false') <> 'true' AND lower(btrim(u.email)) <> 'clubhouse-e2e@playmatchday.com';
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'An admin would lose: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(bare, ', ') INTO bad FROM rel WHERE NOT stays AND relkind <> 'S' AND has_table_privilege('authenticated', oid, 'SELECT, INSERT, UPDATE, DELETE');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Still open to any sign-in: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(bare, ', ') INTO bad FROM rel WHERE relkind <> 'S' AND NOT has_table_privilege('service_role', oid, 'SELECT');
  IF bad IS NOT NULL THEN RAISE NOTICE 'The server could not read these before either: %', bad; END IF;
END $$;

-- One row to read: how many closed, what is missing, functions still callable, file rules, and who sees less than before.
SELECT (SELECT count(*) FROM rel WHERE caps IS NOT NULL) AS tables_that_ask_for_a_permission,
  (SELECT count(*) FROM rel WHERE NOT stays AND relkind <> 'S') AS tables_now_server_only,
  (SELECT count(*) FROM fn WHERE NOT stays) AS functions_now_server_only,
  (SELECT string_agg(name, ', ') FROM fn WHERE stays AND NOT trg) AS functions_left,
  (SELECT string_agg(name, ', ') FROM keep WHERE name NOT IN (SELECT bare FROM rel)) AS listed_but_not_in_the_database,
  (SELECT string_agg(tablename || ': ' || policyname || ' (' || cmd || ' to ' || array_to_string(roles, '/') || ')', '; ') FROM pg_policies WHERE schemaname = 'storage') AS file_rules,
  (SELECT string_agg(z.who || ': ' || z.t, E'\n' ORDER BY z.who) FROM (SELECT a.who, string_agg(a.name, ', ' ORDER BY a.name) AS t FROM seen a JOIN seen b ON b.stage = 'before' AND b.who = a.who AND b.name = a.name
     WHERE a.stage = 'after' AND NOT a.ok AND b.ok AND a.who <> 'nobody@example.invalid' GROUP BY a.who) z) AS who_sees_less_than_before;
COMMIT;
