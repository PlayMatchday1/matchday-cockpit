-- 0291: Veo film matching by camera and start time (Ryan, 2026-12-30).
--
-- Adds, and changes no existing value:
--   veo_cameras          one row per Veo camera ID: serial, cities, usual fields, its own auto-post switch
--   veo_recording_posts  one row per (film, match chat) a film went into, so a film can never go into the
--                        same chat twice, and one film can go into two back to back matches
--   veo_settings         the Veo tab's Auto-post switch (on, which is today's state), the camera matching
--                        switch (OFF), and the lookup health counters
--   veo_recordings       the Veo record for each film (camera, start, end), the lookup state, what camera
--                        matching decided, and why a film was marked done without posting
--
-- Nothing here posts, and nothing here moves a film between waiting, posted and done.
-- camera_matching starts OFF. While it is off every film is decided by its title exactly as it is today,
-- and the per-camera switches do nothing; camera matching only records what it would have done.

CREATE TABLE IF NOT EXISTS public.veo_cameras (
  camera_id        text        PRIMARY KEY,                 -- Veo's camera ID (a UUID), from its match record
  serial           text,                                    -- the printed serial, e.g. VC3-133090; typed in by staff
  cities           text[]      NOT NULL DEFAULT '{}',       -- city codes (ATX, HOU, ...); empty = New camera, never auto-posts
  usual_field_ids  bigint[]    NOT NULL DEFAULT '{}',       -- staff override for the usual venue; empty = worked out from recent films
  auto_post        boolean     NOT NULL DEFAULT false,      -- acts only while veo_settings.camera_matching is on
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_film_at     timestamptz,                             -- start of its most recent film
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        REFERENCES public.app_users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public.veo_recording_posts (
  recording_id      text        NOT NULL,                   -- veo_recordings.recording_id
  match_api_id      bigint      NOT NULL,                   -- mdapi_matches.api_id == the chat id
  method            text        NOT NULL CHECK (method IN ('title', 'camera', 'staff')),
  posted_by_user_id uuid        REFERENCES public.app_users(id) ON DELETE SET NULL,
  posted_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (recording_id, match_api_id)
);

CREATE TABLE IF NOT EXISTS public.veo_settings (
  id                    smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  auto_post             boolean     NOT NULL DEFAULT true,  -- the Veo films tab switch; on = today's state
  camera_matching       boolean     NOT NULL DEFAULT false, -- off = title matching decides, as today
  lookup_fail_streak    integer     NOT NULL DEFAULT 0,     -- Veo lookups that failed in a row
  lookup_last_ok_at     timestamptz,
  lookup_last_error     text,
  lookup_alert_sent_at  timestamptz,                        -- one alert per outage, not one per film
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid        REFERENCES public.app_users(id) ON DELETE SET NULL
);
INSERT INTO public.veo_settings (id, auto_post, camera_matching) VALUES (1, true, false) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.veo_recordings
  ADD COLUMN IF NOT EXISTS veo_camera_id        text,
  ADD COLUMN IF NOT EXISTS veo_start            timestamptz,   -- start as used for matching
  ADD COLUMN IF NOT EXISTS veo_end              timestamptz,
  ADD COLUMN IF NOT EXISTS veo_duration_s       integer,
  ADD COLUMN IF NOT EXISTS veo_start_estimated  boolean     NOT NULL DEFAULT false, -- Veo sent a placeholder start; this is end minus length
  -- null = a film from before this migration, which the lookup job never touches.
  -- 'pending' = look it up (again); 'ok'; 'not_found'; 'login'; 'gave_up'.
  ADD COLUMN IF NOT EXISTS veo_lookup_status    text CHECK (veo_lookup_status IN ('pending', 'ok', 'not_found', 'login', 'gave_up')),
  ADD COLUMN IF NOT EXISTS veo_lookup_attempts  integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS veo_lookup_at        timestamptz,
  -- What camera matching decided, written whether or not it was allowed to act:
  --   {"action":"post"|"review","apiIds":[...],"reason":"...","why":[...],"candidates":[...],"movedTo":"ATX"|null}
  ADD COLUMN IF NOT EXISTS camera_decision      jsonb,
  ADD COLUMN IF NOT EXISTS decided_by           text CHECK (decided_by IN ('title', 'camera', 'staff')),
  -- Why a film is done without having been posted, and what it was waiting on before, so it can be put back.
  ADD COLUMN IF NOT EXISTS done_reason          text,
  ADD COLUMN IF NOT EXISTS prior_queue_reason   text;

CREATE INDEX IF NOT EXISTS veo_recordings_lookup_pending_idx
  ON public.veo_recordings (created_at)
  WHERE veo_lookup_status = 'pending';
CREATE INDEX IF NOT EXISTS veo_recordings_camera_idx
  ON public.veo_recordings (veo_camera_id, veo_start DESC);

ALTER TABLE public.veo_cameras         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.veo_recording_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.veo_settings        ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS veo_cameras_admin_select ON public.veo_cameras;
CREATE POLICY veo_cameras_admin_select ON public.veo_cameras FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.app_users
    WHERE LOWER(app_users.email) = LOWER(auth.jwt() ->> 'email') AND app_users.is_admin = true));

DROP POLICY IF EXISTS veo_recording_posts_admin_select ON public.veo_recording_posts;
CREATE POLICY veo_recording_posts_admin_select ON public.veo_recording_posts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.app_users
    WHERE LOWER(app_users.email) = LOWER(auth.jwt() ->> 'email') AND app_users.is_admin = true));

DROP POLICY IF EXISTS veo_settings_admin_select ON public.veo_settings;
CREATE POLICY veo_settings_admin_select ON public.veo_settings FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.app_users
    WHERE LOWER(app_users.email) = LOWER(auth.jwt() ->> 'email') AND app_users.is_admin = true));

-- Every film already in a chat, recorded against that chat. Auto-posts as 'title', hand assignments as 'staff'.
INSERT INTO public.veo_recording_posts (recording_id, match_api_id, method, posted_by_user_id, posted_at)
  SELECT r.recording_id, r.matched_api_id,
         CASE WHEN r.posted_by_user_id IS NULL THEN 'title' ELSE 'staff' END,
         r.posted_by_user_id, COALESCE(r.posted_at, r.updated_at)
  FROM public.veo_recordings r
  WHERE r.status = 'posted' AND r.matched_api_id IS NOT NULL
ON CONFLICT (recording_id, match_api_id) DO NOTHING;

UPDATE public.veo_recordings
   SET decided_by = CASE WHEN posted_by_user_id IS NULL THEN 'title' ELSE 'staff' END
 WHERE status = 'posted' AND decided_by IS NULL;

-- The 12 cameras seen so far (sweep of all 696 films, 2026-12-30). Their own switches are on, which does
-- nothing until camera_matching is turned on. A camera first seen after this starts off, with no city.
-- Serials are the four Ryan gave; the rest are blank until someone types them in.
INSERT INTO public.veo_cameras (camera_id, serial, cities, usual_field_ids, auto_post) VALUES
  ('f17fdc99-2c25-4294-8c59-e7ff23f07989', NULL,         '{SATX}',    '{}', true),  -- Soccer Central, Jul 27 to Nov 19
  ('3bae8610-72eb-469a-a398-78fadf8c89c1', 'VC3-133090', '{SATX}',    '{}', true),  -- Soccer Central
  ('3d6b0f9e-1abb-4b0d-b858-5b8fcd827282', NULL,         '{SATX}',    '{}', true),  -- Soccer Central since Dec 4
  ('eddc3104-fda0-47e4-aa29-40573a7743f6', NULL,         '{HOU}',     '{}', true),         -- ATH Pearland
  ('c631a7c9-7e6c-45dd-a975-298ca0cb71e4', NULL,         '{HOU}',     '{}', true),              -- Houston, no usual field (Ryan)
  ('24ad1911-2db2-4c5e-8209-3908212eb671', 'VC3-85655',  '{ATL}',     '{}', true),          -- Dresden Park; has filmed PRUMC and Keswick
  ('ef51d2df-fc60-40d6-bcb9-741a4551453b', 'VC3-86152',  '{STL}',     '{}', true),              -- moves between St. Louis fields
  ('c69e0a91-80db-4a43-be78-f925de2cd803', NULL,         '{ATX}',     '{}', true),              -- moves between Austin fields
  ('1604db15-9b00-4634-97d8-49320b6867aa', NULL,         '{OKC}',     '{}', true),          -- Scissortail, last film Oct 10
  ('99195253-0c9d-4bae-8326-f25d66e4a87a', 'VC3-38325',  '{DFW}',     '{}', true),          -- Crossbar Rowlett ("ROW")
  ('f3024d3d-c4e8-4f22-8b77-ea773dcfa6e5', NULL,         '{HOU,DFW}', '{}', true),              -- two cities (Ryan): posts only on one fit plus a title that names the field
  ('ca9215d5-fffb-4c1c-90ae-9219982094ad', NULL,         '{ELP}',     '{}', true)               -- El Paso, last film Aug 20
ON CONFLICT (camera_id) DO NOTHING;

COMMENT ON TABLE public.veo_cameras IS
  'One row per Veo camera ID. cities empty = New camera (never auto-posts). auto_post acts only while veo_settings.camera_matching is on.';
COMMENT ON TABLE public.veo_recording_posts IS
  'One row per (film, match chat). The primary key is what stops a film going into the same chat twice.';
COMMENT ON COLUMN public.veo_recordings.done_reason IS
  'Set when a film is done WITHOUT having been posted, e.g. not_posted_older_film. prior_queue_reason holds what it was waiting on, so it can be put back.';
