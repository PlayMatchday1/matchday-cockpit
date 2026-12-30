-- 0294: corrections Ryan made by hand on 2026-12-30, recorded so the repo matches the database.
-- ALREADY APPLIED. Every statement is idempotent; running it again changes nothing.
--
-- A camera's city is never taken from titles or from where its films were posted. 0291 did that for 3d6b
-- and 0293 took a club's city from its name for "El Paso"; both were wrong.

-- 3d6b is VC3-124291, a Veo Cam 3 registered 2026-12-02 in the club okc-v5667f8f. It films Scissortail.
UPDATE public.veo_cameras
   SET cities = '{OKC}', serial = 'VC3-124291', usual_field_ids = '{}', updated_at = now()
 WHERE camera_id = '3d6b0f9e-1abb-4b0d-b858-5b8fcd827282'
   AND (cities <> '{OKC}' OR serial IS DISTINCT FROM 'VC3-124291');

-- f302 is VC3-07395, the Dallas camera at J. J. Pearce. One city, not Houston and Dallas.
UPDATE public.veo_cameras
   SET cities = '{DFW}', serial = 'VC3-07395', updated_at = now()
 WHERE camera_id = 'f3024d3d-c4e8-4f22-8b77-ea773dcfa6e5'
   AND (cities <> '{DFW}' OR serial IS DISTINCT FROM 'VC3-07395');

-- The Veo club named "El Paso" is not a city: it has been used for Houston and now holds a Dallas camera.
-- With no cities the club says nothing and the camera decides.
UPDATE public.veo_clubs
   SET cities = '{}', updated_at = now()
 WHERE slug = 'el-paso' AND cities <> '{}';
