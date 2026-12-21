-- Teacher approval for new students (Allow / Reject / Block).
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again. Students who already have an account stay approved.
alter table public.accounts add column if not exists status text not null default 'approved'
  check (status in ('approved', 'pending', 'blocked'));
