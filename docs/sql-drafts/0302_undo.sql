-- UNDO 0302: puts back exactly what it took away, from the list it saved. Run only if something breaks: it reopens the
-- database to anyone with the public key.
BEGIN;
DO $$
DECLARE x record; n int := 0;
BEGIN
  FOR x IN SELECT statement FROM public.access_undo WHERE step = '0302' ORDER BY id LOOP EXECUTE x.statement; n := n + 1; END LOOP;
  IF n = 0 THEN RAISE EXCEPTION 'Nothing saved for 0302, so there is nothing to undo.'; END IF;
END $$;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon;
ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
DELETE FROM public.access_undo WHERE step = '0302';
COMMIT;
