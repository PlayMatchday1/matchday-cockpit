-- UNDO of 0303: signed-in accounts get back exactly what they had before it. 0302 stays in place.
BEGIN;
DO $$ DECLARE x record; BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0303') THEN RAISE EXCEPTION 'Nothing is saved for 0303, so there is nothing to undo.'; END IF;
  FOR x IN SELECT statement FROM public.access_undo WHERE step = '0303' ORDER BY id LOOP EXECUTE x.statement; END LOOP;
END $$;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;
DROP FUNCTION public.staff_may(text[]);
DELETE FROM public.access_undo WHERE step = '0303';
COMMIT;
