-- 0305: NOBODY KEEPS A RIGHT TO CHANGE A TABLE THAT NO PAGE USES (Ryan, 2027-01-02).
--
-- Signed-in staff could still add, change and delete rows in tables the pages only read, the copies of MatchDay (mdapi_*) above
-- all. A page that saves goes through the server, or writes one of the tables below in the way the list says. Everything else
-- becomes read only for a sign-in. scripts/direct-tables-test.ts checks the list against the code.
-- The server and the nightly jobs write with their own key and are not touched. What goes is saved for the undo.
-- UNDO: 0305_undo.sql.
BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$ BEGIN
  IF to_regprocedure('public.staff_may(text[])') IS NULL THEN RAISE EXCEPTION 'Run 0303 first. Nothing was changed.'; END IF;
  IF EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0305') THEN RAISE EXCEPTION '0305 has already been run. Nothing was changed.'; END IF;
END $$;

-- THE LIST: what a page does to each table itself. A table not here is only read.
CREATE TEMP TABLE writes (name text PRIMARY KEY, may text[]) ON COMMIT DROP;
INSERT INTO writes VALUES
  ('app_settings', '{UPDATE}'),
  ('cm_action_items', '{INSERT,UPDATE,DELETE}'),
  ('cm_action_updates', '{INSERT,UPDATE,DELETE}'),
  ('doc_sections', '{INSERT,UPDATE,DELETE}'),
  ('docs', '{INSERT,UPDATE,DELETE}'),
  ('field_goal_actions', '{INSERT,UPDATE,DELETE}'),
  ('field_goal_plan', '{INSERT,UPDATE}'),
  ('field_goal_rows', '{INSERT,UPDATE,DELETE}'),
  ('field_goal_targets', '{INSERT,UPDATE,DELETE}'),
  ('field_launch_tasks', '{INSERT,UPDATE,DELETE}'),
  ('fin_change_log', '{INSERT}'),
  ('fin_expenses', '{INSERT,UPDATE,DELETE}'),
  ('fin_revenue', '{INSERT,UPDATE,DELETE}'),
  ('fin_venue_aliases', '{INSERT}'),
  ('fin_venue_cost_overrides', '{INSERT,UPDATE,DELETE}'),
  ('fin_venue_fields', '{INSERT}'),
  ('fin_venues', '{INSERT,UPDATE}'),
  ('goal_comments', '{INSERT,DELETE}'),
  ('goal_progress_history', '{INSERT}'),
  ('goals', '{INSERT,UPDATE,DELETE}'),
  ('growth_cities', '{INSERT,UPDATE,DELETE}'),
  ('kanban_cards', '{INSERT,UPDATE,DELETE}'),
  ('kanban_checklist_items', '{INSERT,UPDATE,DELETE}'),
  ('kanban_releases', '{INSERT,UPDATE}'),
  ('opex_projections', '{INSERT,UPDATE,DELETE}'),
  ('partner_dashboards', '{INSERT,UPDATE,DELETE}'),
  ('pd_assignments', '{INSERT,UPDATE}'),
  ('plan_cities', '{INSERT,UPDATE}'),
  ('plan_hires', '{INSERT,UPDATE,DELETE}');

CREATE TEMP TABLE gone ON COMMIT DROP AS
  SELECT c.oid::regclass::text AS name, c.relname::text AS bare, a.privilege_type AS p, NULL::name AS col FROM pg_class c, aclexplode(c.relacl) a
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f') AND a.grantee = 'authenticated'::regrole AND a.privilege_type <> 'SELECT'
  UNION ALL
  SELECT c.oid::regclass::text, c.relname::text, a.privilege_type, t.attname FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped, aclexplode(t.attacl) a
  WHERE c.relnamespace = 'public'::regnamespace AND a.grantee = 'authenticated'::regrole AND a.privilege_type <> 'SELECT';
DELETE FROM gone g USING writes w WHERE w.name = g.bare AND g.p = ANY (w.may);
INSERT INTO public.access_undo (step, statement)
  SELECT '0305', format('GRANT %s%s ON TABLE %s TO authenticated', p, CASE WHEN col IS NULL THEN '' ELSE format(' (%I)', col) END, name) FROM gone ORDER BY name, p;
DO $$ DECLARE x record; BEGIN
  FOR x IN SELECT DISTINCT name, p FROM gone LOOP EXECUTE format('REVOKE %s ON TABLE %s FROM authenticated', x.p, x.name); END LOOP;
END $$;

DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(c.relname || ' ' || v.p, ', ') INTO bad FROM pg_class c CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE']) v(p) LEFT JOIN writes w ON w.name = c.relname
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND has_table_privilege('authenticated', c.oid, v.p) AND NOT coalesce(v.p = ANY (w.may), false);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Still writable: %. Nothing was changed.', bad; END IF;
  SELECT string_agg(w.name || ' ' || v.p, ', ') INTO bad FROM writes w, unnest(w.may) v(p) WHERE to_regclass('public.' || w.name) IS NOT NULL AND NOT has_table_privilege('authenticated', to_regclass('public.' || w.name), v.p);
  IF bad IS NOT NULL THEN RAISE NOTICE 'A page writes these but a sign-in had no right before this either: %', bad; END IF;
END $$;
SELECT (SELECT count(DISTINCT name) FROM gone) AS tables_changed, (SELECT count(*) FROM writes WHERE to_regclass('public.' || name) IS NOT NULL) AS tables_a_page_still_writes,
  (SELECT string_agg(DISTINCT bare, ', ') FROM gone WHERE bare LIKE 'mdapi%') AS matchday_copies_now_read_only;
COMMIT;
