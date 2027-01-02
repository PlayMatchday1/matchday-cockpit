-- UNDO of 0305: gives back the rights it took.
BEGIN;
DO $$ DECLARE x record; BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.access_undo WHERE step = '0305') THEN RAISE EXCEPTION 'Nothing is saved for 0305, so there is nothing to undo.'; END IF;
  FOR x IN SELECT statement FROM public.access_undo WHERE step = '0305' ORDER BY id LOOP EXECUTE x.statement; END LOOP;
END $$;
DELETE FROM public.access_undo WHERE step = '0305';
COMMIT;
