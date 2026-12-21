-- Student accounts (name, email, password) and the class code.
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again: it does not delete any data.

create table if not exists public.accounts (
  email         text primary key check (email = lower(trim(email)) and length(email) between 3 and 254),
  pass_hash     text not null,   -- the password itself is never stored
  pass_salt     text not null,
  fails         int not null default 0,
  locked_until  timestamptz,
  created_at    timestamptz not null default now()
);

create table if not exists public.settings (
  key    text primary key,
  value  text not null
);

-- Same security as the other tables: only the Edge Function can read or write them.
alter table public.accounts enable row level security;
alter table public.settings enable row level security;

revoke all on public.accounts, public.settings from anon, authenticated;
grant all on public.accounts, public.settings to service_role;
