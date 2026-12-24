-- What a public demo needs on top: a cap on new accounts, throwaway accounts that disappear after a day, and the books of
-- the simulated Stripe that takes over when no Stripe test key is set.

alter table public.settings add column signups_per_hour int not null default 30;
alter table public.settings add column demos_per_source int not null default 5;   -- "Try it" accounts per network address and hour
alter table public.settings add column demo_hours int not null default 24;
alter table public.settings add column account_days int not null default 14;       -- accounts made with an email; this is a demo, nothing is kept for long
alter table public.settings add column simulated_steps_per_day int not null default 80;
alter table public.accounts add column demo_until timestamptz;  -- the sweep deletes the account after this; null = keep
create index accounts_demo_idx on public.accounts (demo_until) where demo_until is not null;

-- A counter, not a count of accounts: deleting an account must not make room for another one.
create table public.signups (hour timestamptz primary key, n int not null);

create or replace function public.on_new_login() returns trigger language plpgsql security definer set search_path = '' as $$
declare s public.settings; v int;
begin
  select * into s from public.settings;
  insert into public.signups as h values (date_trunc('hour', now()), 1)
  on conflict (hour) do update set n = h.n + 1 where h.n < s.signups_per_hour returning h.n into v;
  if v is null then raise exception 'signups_full'; end if;
  -- "Try it" makes addresses like demo-…@example.com. Whoever signs up with one by hand gets a throwaway account too.
  insert into public.accounts (user_id, demo_until)
  values (new.id, now() + case when new.email like 'demo-%@example.com' then make_interval(hours => s.demo_hours) else make_interval(days => s.account_days) end) on conflict do nothing;
  return new;
end $$;

create function public.signups_full() returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select n from public.signups where hour = date_trunc('hour', now())), 0) >= (select signups_per_hour from public.settings) $$;

-- One network address can't take the whole hour. The address itself is never stored, only a keyed hash that changes every hour.
create table public.demo_sources (hour timestamptz, source text, n int not null, primary key (hour, source));
create function public.count_demo(p_source text) returns boolean language sql security definer set search_path = '' as $$
  insert into public.demo_sources as d values (date_trunc('hour', now()), p_source, 1)
  on conflict (hour, source) do update set n = d.n + 1 where d.n < (select demos_per_source from public.settings) returning true $$;

-- Closes expired accounts. The normal deletion does the rest, so a demo subscription is cancelled first as well.
create function public.close_old_demos() returns int language plpgsql security definer set search_path = '' as $$
declare u uuid; n int := 0;
begin
  for u in select user_id from public.accounts where demo_until < now() and not closing order by demo_until limit 25 loop
    perform public.start_deletion(u);
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---- simulated Stripe: its customers, subscriptions, invoices, payments and checkout pages ----
create table public.simulated_objects (
  id text primary key,
  kind text not null check (kind in ('customer', 'subscription', 'invoice', 'payment_intent', 'session')),
  customer text not null,
  version int not null default 1,
  seq bigint generated always as identity,
  data jsonb not null,
  created_at timestamptz not null default now()
);
create index simulated_objects_customer_idx on public.simulated_objects (customer, seq desc);

-- All rows or none. version 0 means "must be new"; otherwise the row must still be the one that was read.
create function public.simulated_commit(p_rows jsonb) returns boolean language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select * from jsonb_to_recordset(p_rows) x (id text, kind text, customer text, version int, data jsonb) order by x.id loop
    if r.version = 0 then
      insert into public.simulated_objects (id, kind, customer, data) values (r.id, r.kind, r.customer, r.data) on conflict do nothing;
    else
      update public.simulated_objects set data = r.data, version = version + 1 where id = r.id and version = r.version;
    end if;
    if not found then raise exception 'changed' using errcode = 'P0002'; end if;
  end loop;
  return true;
exception when no_data_found then return false;
end $$;

create table public.daily_steps (day date, user_id uuid references public.accounts (user_id) on delete cascade, n int not null, primary key (day, user_id));
create index daily_steps_user_idx on public.daily_steps (user_id);
create function public.count_step(p_user uuid) returns boolean language sql security definer set search_path = '' as $$
  insert into public.daily_steps as d values ((now() at time zone 'utc')::date, p_user, 1)
  on conflict (day, user_id) do update set n = d.n + 1 where d.n < (select simulated_steps_per_day from public.settings) returning true $$;

-- Leftovers nobody needs: simulated books of people who are gone, old counters.
create function public.tidy_up() returns void language sql security definer set search_path = '' as $$
  delete from public.simulated_objects s using public.deletions d
    where d.stripe_customer_id = s.customer and d.step = 'done' and d.finished_at < now() - interval '1 day';
  -- Never waits for a row: a person deleting a transcript clears the same answers, and two that wait for each other fail.
  update public.credit_uses set result = null where id in (select id from public.credit_uses
    where kind = 'search' and result is not null and finished_at < now() - interval '1 day' for update skip locked);
  delete from public.signups where hour < now() - interval '2 days';
  delete from public.demo_sources where hour < now() - interval '2 days';
  delete from public.daily_steps where day < (now() at time zone 'utc')::date - 2;
  delete from public.daily_calls where day < (now() at time zone 'utc')::date - 31;
  delete from public.stripe_events where received_at < now() - interval '40 days';  -- Stripe stops repeating after three
$$;

-- Same start as in 0001 and 0003: nobody may do anything, the server role may.
alter table public.signups enable row level security;
alter table public.simulated_objects enable row level security;
alter table public.demo_sources enable row level security;
alter table public.daily_steps enable row level security;
revoke all on public.signups, public.simulated_objects, public.demo_sources, public.daily_steps from anon, authenticated;
grant all on public.signups, public.simulated_objects, public.demo_sources, public.daily_steps to service_role;
revoke all on function public.on_new_login(), public.signups_full(), public.close_old_demos(), public.simulated_commit(jsonb), public.count_demo(text), public.count_step(uuid), public.tidy_up() from public, anon, authenticated;
grant execute on function public.signups_full(), public.close_old_demos(), public.simulated_commit(jsonb), public.count_demo(text), public.count_step(uuid), public.tidy_up() to service_role;
