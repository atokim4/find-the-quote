-- Tables. Browsers may only read their own rows; every write that matters goes through a function (0002, 0003).
create extension if not exists vector with schema extensions;

create table public.settings (
  only_row boolean primary key default true check (only_row),
  free_credits int not null default 20,          -- per calendar month
  pro_credits int not null default 500,          -- per paid period
  topup_credits int not null default 200,
  daily_calls_per_person int not null default 60,
  daily_calls_whole_app int not null default 3000,
  -- Bytes on disk, roughly: the text itself plus 2,000 for each passage's row and vector. The free database holds 500 MB.
  bytes_free int not null default 1500000,       -- three long interviews
  bytes_pro int not null default 6000000,
  bytes_whole_app int not null default 150000000,
  recheck_minutes int not null default 0,        -- the sweep leaves an account alone for this long after checking it
  hold_seconds int not null default 120,         -- how long a reserved credit waits for its AI call
  late_payment_hours int not null default 3      -- Stripe charges a renewal about an hour after the period ends
);
insert into public.settings default values;

create table public.admins (user_id uuid primary key references auth.users (id) on delete cascade);

create table public.accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  plan text not null default 'free' check (plan in ('free', 'pro')),
  -- why the account is on Free although Stripe knows it; null when nothing is wrong
  lock_reason text check (lock_reason in ('payment_failed', 'refunded', 'ended', 'not_paid_yet')),
  stripe_customer_id text unique,
  subscription_id text,
  subscription_status text,
  period_end timestamptz,
  cancels_at timestamptz,
  disputed boolean not null default false,
  duplicate_subscriptions int not null default 0,
  sync_ticket bigint not null default 0,         -- ticket of the newest Stripe reading we applied
  synced_at timestamptz,
  checked_at timestamptz,                        -- last time the sweep tried, also when it failed: a broken account waits its turn
  closing boolean not null default false,        -- set first when the person deletes the account
  created_at timestamptz not null default now()
);
create index accounts_sweep_idx on public.accounts (checked_at nulls first) where stripe_customer_id is not null;

create sequence public.sync_tickets;

create table public.credit_grants (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  kind text not null check (kind in ('free', 'pro', 'topup')),
  source text not null,                          -- 'free:2026-12', an invoice id or a payment id
  amount int not null check (amount >= 0),
  spent int not null default 0 check (spent >= 0),
  held int not null default 0 check (held >= 0),
  revoked int not null default 0 check (revoked >= 0), -- taken back after a refund; absolute, not a running sum
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, source),                      -- the same payment can never grant twice
  check (spent + held <= amount)
);

create table public.credit_uses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  request_key text not null check (length(request_key) between 8 and 120),
  input_hash text not null,
  kind text not null check (kind in ('index', 'search')),
  status text not null check (status in ('reserved', 'settled', 'returned')),
  grant_id bigint not null references public.credit_grants (id) on delete cascade,
  attempt int not null default 1,
  held_until timestamptz not null,
  result jsonb,                                  -- what the call produced, so a retry gets it back without paying again
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (user_id, request_key)
);
create index credit_uses_held_idx on public.credit_uses (held_until) where status = 'reserved';
create index credit_uses_grant_idx on public.credit_uses (grant_id);

create table public.daily_calls (day date, user_id uuid references public.accounts (user_id) on delete cascade, calls int not null, primary key (day, user_id));
create index daily_calls_user_idx on public.daily_calls (user_id);
create table public.daily_calls_app (day date primary key, calls int not null);

create table public.stripe_events (
  id text primary key,
  type text not null,
  customer_id text,
  status text not null check (status in ('working', 'done', 'failed')),
  attempts int not null default 1,
  working_until timestamptz not null,
  note text,
  received_at timestamptz not null default now(),
  finished_at timestamptz
);

-- One line per thing that changed, in codes. explain_account() turns them into sentences.
create table public.account_log (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  at timestamptz not null default now(),
  cause text not null check (cause in ('webhook', 'sweep', 'person')),
  event_type text,
  change text not null,
  detail jsonb not null default '{}'
);
create index account_log_user_idx on public.account_log (user_id, id desc);

-- No foreign key on purpose: this row must outlive the account it deletes.
create table public.deletions (
  user_id uuid primary key,
  stripe_customer_id text,
  step text not null default 'cancel_subscription' check (step in ('cancel_subscription', 'delete_data', 'delete_login', 'done')),
  attempts int not null default 0,
  last_error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index deletions_open_idx on public.deletions (started_at) where step <> 'done';
create index deletions_customer_idx on public.deletions (stripe_customer_id);

create table public.transcripts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  title text not null check (length(title) between 1 and 200),
  passages int not null,                         -- how many; a transcript never changes after it was added
  bytes int not null,
  created_at timestamptz not null default now()
);
create index transcripts_user_idx on public.transcripts (user_id);

create table public.passages (
  id bigint generated always as identity primary key,
  transcript_id uuid not null references public.transcripts (id) on delete cascade,
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  position int not null,
  speaker text check (length(speaker) <= 80),
  said_at text check (length(said_at) <= 12),
  body text not null check (length(body) between 1 and 1500),  -- about 400 tokens; the model reads 512
  asked text check (length(asked) <= 300),                    -- the question this passage answers; the model reads both
  asked_by text check (length(asked_by) <= 80),
  embedding extensions.vector(384),
  unique (transcript_id, position)
);
create index passages_user_idx on public.passages (user_id);

create table public.saved_passages (
  user_id uuid not null default auth.uid() references public.accounts (user_id) on delete cascade,
  passage_id bigint not null references public.passages (id) on delete cascade,
  note text not null default '' check (length(note) <= 500),
  created_at timestamptz not null default now(),
  primary key (user_id, passage_id)
);
create index saved_passages_passage_idx on public.saved_passages (passage_id);

-- Every new login gets an account row.
create function public.on_new_login() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.accounts (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger on_new_login after insert on auth.users for each row execute function public.on_new_login();

-- Row level security: own rows only. Supabase grants broad table rights by default, so start from nothing.
do $$ declare t text; begin
  foreach t in array array['settings','admins','accounts','credit_grants','credit_uses','daily_calls','daily_calls_app',
    'stripe_events','account_log','deletions','transcripts','passages','saved_passages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
revoke all on sequence public.sync_tickets from anon, authenticated;
grant usage on sequence public.sync_tickets to service_role;

grant select on public.settings, public.accounts, public.credit_grants, public.credit_uses, public.account_log,
  public.transcripts, public.saved_passages to authenticated;
grant select (id, transcript_id, user_id, position, speaker, said_at, body, asked, asked_by) on public.passages to authenticated;
grant insert (passage_id, note), update (note), delete on public.saved_passages to authenticated;
grant delete on public.transcripts to authenticated;

create policy "prices and limits are public" on public.settings for select to authenticated using (true);
create policy "own account" on public.accounts for select to authenticated using (user_id = (select auth.uid()));
create policy "own grants" on public.credit_grants for select to authenticated using (user_id = (select auth.uid()));
create policy "own uses" on public.credit_uses for select to authenticated using (user_id = (select auth.uid()));
create policy "own log" on public.account_log for select to authenticated using (user_id = (select auth.uid()));
create policy "own transcripts" on public.transcripts for select to authenticated using (user_id = (select auth.uid()));
create policy "delete own transcripts" on public.transcripts for delete to authenticated using (user_id = (select auth.uid()));
create policy "own passages" on public.passages for select to authenticated using (user_id = (select auth.uid()));
create policy "own saved" on public.saved_passages for select to authenticated using (user_id = (select auth.uid()));
create policy "save own passages" on public.saved_passages for insert to authenticated with check (
  user_id = (select auth.uid())
  and exists (select 1 from public.passages p where p.id = passage_id and p.user_id = (select auth.uid())));
create policy "edit own notes" on public.saved_passages for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "unsave own" on public.saved_passages for delete to authenticated using (user_id = (select auth.uid()));
