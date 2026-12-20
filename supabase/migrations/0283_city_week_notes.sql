-- 0283: city_week_notes, the Notes row on Last Week by City (/match-ops/slate-review).
--
-- Ryan, 2026-12-14. One note per city per week, typed by staff in the meeting and shown bold as the
-- first row of that city's card (and in the PDF). Editing replaces the text; clearing the box deletes
-- the row. updated_by / updated_at are shown under the note ("who and when").
--
-- city is the MatchDay city name the report keys on (mdapi_matches.city_name, e.g. "Dallas / Fort
-- Worth", "Oklahoma City"), the same name cityNameFor() gives for a city manager's city_identifier.
-- week_start is the Monday of the Monday to Sunday week.
--
-- NO POLICIES for anon or authenticated: every read and write goes through /api/last-week-by-city
-- with the service role, after the Match Ops gate (city managers: their own city only), and every
-- save and clear writes one change_log row under "Last Week by City · note".
--
-- Apply in the Supabase SQL Editor. Not applied by the app.

create table if not exists city_week_notes (
  city        text        not null,
  week_start  date        not null,
  body        text        not null,
  updated_by  text        not null,               -- the Clubhouse user's email
  updated_at  timestamptz not null default now(),
  primary key (city, week_start),
  constraint city_week_notes_monday_chk check (extract(isodow from week_start) = 1),
  constraint city_week_notes_body_chk check (length(btrim(body)) > 0 and length(body) <= 4000)
);

create index if not exists city_week_notes_week_idx on city_week_notes (week_start);

alter table city_week_notes enable row level security;
-- (no policies: service role only)
