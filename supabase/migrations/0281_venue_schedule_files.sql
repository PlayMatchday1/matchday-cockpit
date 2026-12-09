-- 0281: venue_schedule_files + the private field-schedules bucket.
--
-- Field Ops > Schedule column, Ryan 2026-12-09: a field's schedule can be an attached FILE
-- (PDF, JPG, PNG, HEIC, Excel, CSV; at most 20 MB) instead of a Drive link. Drive links have been
-- unreliable. fin_venues.schedule_url stays and keeps working for fields whose schedule is online.
--
-- ONE ROW PER UPLOADED VERSION. Replacing a file inserts a new row and leaves the old row and the
-- old object alone, so a replace never loses anything. The current file is the newest row with
-- removed_at null; the History list is every row with removed_at null, newest first. "Remove"
-- sets removed_at / removed_by and keeps the object in the bucket (a soft remove, so a mistaken
-- remove can still be recovered by hand).
--
-- NO POLICIES FOR authenticated, on the table or on the bucket. Every read and write goes through
-- /api/field-ops/schedule-files with the service role after the Match Ops gate
-- (authenticateMatchOpsRead), the same gate the Field Ops page has. Files open through a signed URL
-- that lasts 5 minutes; the bucket is never public.
--
-- storage_path is '{venue_id}/{uuid}/{sanitized file name}'. venue_id first so one venue's files
-- list under one prefix.
--
-- Apply in the Supabase SQL Editor. Not applied by the app.

create table if not exists venue_schedule_files (
  id            uuid        primary key default gen_random_uuid(),
  venue_id      bigint      not null references fin_venues(id) on delete restrict,
  storage_path  text        not null unique,
  file_name     text        not null check (length(file_name) between 1 and 200),
  content_type  text        not null,
  size_bytes    bigint      not null check (size_bytes > 0 and size_bytes <= 20971520),
  uploaded_by   uuid        not null references app_users(id),
  uploaded_at   timestamptz not null default now(),
  removed_by    uuid        references app_users(id),
  removed_at    timestamptz,
  check ((removed_at is null) = (removed_by is null))
);

create index if not exists venue_schedule_files_venue_idx
  on venue_schedule_files (venue_id, uploaded_at desc);

alter table venue_schedule_files enable row level security;
-- (no policies: service role only)

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'field-schedules', 'field-schedules', false, 20971520,
  array[
    'application/pdf',
    'image/jpeg', 'image/png', 'image/heic', 'image/heif',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'text/csv'
  ]
)
on conflict (id) do nothing;
