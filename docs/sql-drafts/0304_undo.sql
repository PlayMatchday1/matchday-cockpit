-- UNDO of 0304: one-city accounts go back to what 0303 left them.
BEGIN;
DO $$ DECLARE x record; BEGIN
  FOR x IN SELECT p.polrelid::regclass::text AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE p.polname = 'own_city' AND c.relnamespace = 'public'::regnamespace LOOP
    EXECUTE format('DROP POLICY own_city ON %s', x.name); END LOOP;
END $$;
DROP FUNCTION public.staff_city();
COMMIT;
