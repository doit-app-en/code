-- Each student's best scores, so lessons stay open on any device.
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run. Safe to run again.
alter table public.students add column if not exists scores jsonb not null default '{}';
