-- Do it English: class server tables (replaces the Google Sheet).
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again: it does not delete any data.

create table if not exists public.students (
  email          text primary key check (email = lower(trim(email)) and length(email) between 3 and 254),
  name           text not null default '',
  cls            text not null default '',
  phone          text not null default '',
  overall        numeric,
  listening      numeric,
  pronounce      numeric,
  lessons        numeric,
  placement      text not null default '',
  last_active    timestamptz,
  updated_at     timestamptz,
  last_reminder  timestamptz,
  done           text[] not null default '{}'
);

create table if not exists public.homework (
  position  int primary key,
  id        text not null,
  title     text not null default '',
  place     text not null default '',
  due       date
);

create table if not exists public.speaking_log (
  log_id      bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  name        text, cls text, email text, topic text,
  seconds     numeric, words numeric, level text,
  fluency     int, accuracy int, vocabulary int, formal int, informal int,
  summary     text
);

create table if not exists public.ai_usage (
  day    date not null,
  email  text not null,
  uses   int not null default 0,
  primary key (day, email)
);

-- Security: no browser can read or write these tables directly.
-- Row Level Security is on and there are no policies, so only the Edge Function
-- (which uses the service role) has access.
alter table public.students     enable row level security;
alter table public.homework     enable row level security;
alter table public.speaking_log enable row level security;
alter table public.ai_usage     enable row level security;

revoke all on public.students, public.homework, public.speaking_log, public.ai_usage from anon, authenticated;
grant all on public.students, public.homework, public.speaking_log, public.ai_usage to service_role;

-- Replace the whole homework list in one transaction.
create or replace function public.replace_homework(items jsonb)
returns int language plpgsql set search_path = public as $$
declare n int;
begin
  lock table homework in exclusive mode;
  delete from homework where true;
  insert into homework (position, id, title, place, due)
  select t.ord,
         t.h->>'id',
         left(coalesce(t.h->>'title', ''), 200),
         left(coalesce(t.h->>'where', ''), 200),
         case when t.h->>'due' ~ '^\d{4}-\d{2}-\d{2}$' then (t.h->>'due')::date end
  from jsonb_array_elements(items) with ordinality as t(h, ord)
  where coalesce(t.h->>'id', '') <> '' and t.ord <= 200;
  get diagnostics n = row_count;
  return n;
end $$;

-- Add or update students from the teacher's class list. Progress is kept.
create or replace function public.save_roster(list jsonb)
returns jsonb language plpgsql set search_path = public as $$
declare s jsonb; mail text; added int := 0; updated int := 0; was_new boolean;
begin
  for s in select value from jsonb_array_elements(list) limit 500 loop
    mail := lower(trim(coalesce(s->>'email', '')));
    continue when length(mail) not between 3 and 254;
    insert into students as t (email, name, cls, phone)
    values (mail, left(coalesce(s->>'name', ''), 120), left(coalesce(s->>'cls', ''), 60), left(coalesce(s->>'phone', ''), 30))
    on conflict (email) do update set
      name  = coalesce(nullif(excluded.name, ''),  t.name),
      cls   = coalesce(nullif(excluded.cls, ''),   t.cls),
      phone = coalesce(nullif(excluded.phone, ''), t.phone)
    returning (xmax = 0) into was_new;
    if was_new then added := added + 1; else updated := updated + 1; end if;
  end loop;
  return jsonb_build_object('added', added, 'updated', updated);
end $$;

-- Daily limits for AI feedback. Returns 'ok', 'daily limit' or 'student limit'.
create or replace function public.take_ai_slot(p_email text, p_day date, p_max_student int, p_max_day int)
returns text language plpgsql set search_path = public as $$
declare total int; mine int;
begin
  perform pg_advisory_xact_lock(hashtext('ai_usage'));
  select coalesce(sum(uses), 0) into total from ai_usage where day = p_day;
  if total >= p_max_day then return 'daily limit'; end if;
  select uses into mine from ai_usage where day = p_day and email = p_email;
  if coalesce(mine, 0) >= p_max_student then return 'student limit'; end if;
  insert into ai_usage (day, email, uses) values (p_day, p_email, 1)
  on conflict (day, email) do update set uses = ai_usage.uses + 1;
  return 'ok';
end $$;

revoke execute on function public.replace_homework(jsonb), public.save_roster(jsonb),
  public.take_ai_slot(text, date, int, int) from public, anon, authenticated;
grant execute on function public.replace_homework(jsonb), public.save_roster(jsonb),
  public.take_ai_slot(text, date, int, int) to service_role;
