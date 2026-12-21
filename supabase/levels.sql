-- Which levels each student has opened with a level code.
-- Run once in Supabase: SQL Editor -> New query -> paste -> Run. Safe to run again.
alter table public.students add column if not exists levels text[] not null default '{}';
