-- Notices for UK subscribers and the two ways to leave. Which notices are owed is worked out in functions-src/lib; here they
-- are written down once each, claimed, and marked as sent.

alter table public.settings add column reminder_days int not null default 7 check (reminder_days between 1 and 14);          -- our choice; the guidance says "reasonable". Up to 14, so that it is true for February too
alter table public.settings add column early_reminder_days int not null default 30 check (early_reminder_days between 2 and 120); -- the additional one before a renewal for a year
alter table public.settings add check (early_reminder_days > reminder_days);
alter table public.settings add column cooling_off_refund text not null default 'used_days' check (cooling_off_refund in ('used_days', 'nothing')); -- what we keep

create table public.notices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  subscription_id text not null,
  kind text not null check (kind in ('early_reminder', 'reminder', 'cooling_off', 'end')),
  about text not null,                           -- the payment's date in London; for 'end' also the moment the person cancelled
  section text not null,                         -- of the gov.uk guidance
  send_at timestamptz not null,
  facts jsonb not null,
  status text not null default 'planned' check (status in ('planned', 'sending', 'sent', 'dropped', 'missed')),
  attempt int not null default 0,
  claimed_until timestamptz,
  sent_at timestamptz,
  unique (subscription_id, kind, about)          -- the same notice can never be written twice
);
create index notices_user_idx on public.notices (user_id);
create index notices_due_idx on public.notices (send_at) where status in ('planned', 'sending');

create table public.mailbox (                    -- stands in for a mail provider: the id is the notice's, so a repeat changes nothing
  id uuid primary key,
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  subject text not null,
  body text not null,
  sent_at timestamptz not null
);
create index mailbox_user_idx on public.mailbox (user_id, sent_at desc);

create table public.leavings (                   -- cooling-off cancellations, written before Stripe is asked to do anything
  subscription_id text primary key,
  user_id uuid not null references public.accounts (user_id) on delete cascade,
  refunds jsonb not null,                        -- [{invoice, intent, amount, before}]
  since timestamptz not null,                    -- start of the cooling-off period
  asked_at timestamptz not null,
  done_at timestamptz,
  attempts int not null default 0
);
create index leavings_user_idx on public.leavings (user_id);
create index leavings_open_idx on public.leavings (attempts, asked_at) where done_at is null;

create function public.notice_about(p_kind text, p_when jsonb) returns text language sql stable set search_path = '' as $$
  select case when p_kind = 'end' then (p_when ->> 'asked') || ':' else '' end
    || to_char(to_timestamp((p_when ->> 'at')::bigint) at time zone 'Europe/London', 'YYYY-MM-DD') $$;

-- p_wanted: everything owed according to the reading with this ticket: [{kind, sub, send_at, section, facts}].
-- New ones are added, planned ones follow the subscription, and what is no longer owed is dropped unless it is on its way.
-- p_until: {subscription: when it stops taking payments, or null}.
create function public.plan_notices(p_user uuid, p_ticket bigint, p_wanted jsonb, p_until jsonb, p_now bigint) returns text
language plpgsql security definer set search_path = '' as $$
declare v_now timestamptz := to_timestamp(p_now); v_keys text[] := '{}'; v_told bigint; r record;
begin
  perform 1 from public.accounts where user_id = p_user and sync_ticket = p_ticket for update;
  if not found then return 'stale'; end if;   -- a newer reading was applied; its own plan counts

  for r in select x.*, public.notice_about(x.kind, x.facts -> 'when') about
      from jsonb_to_recordset(p_wanted) x (sub text, kind text, send_at bigint, section text, facts jsonb) loop
    -- The price changed after the reminder went out: the person needs the right amount, so one more goes out.
    if r.kind = 'reminder' then
      select (n.facts ->> 'price')::bigint into v_told from public.notices n where n.subscription_id = r.sub and n.kind = r.kind and n.status = 'sent'
        and (n.about = r.about or n.about like r.about || ':%') order by n.sent_at desc limit 1;
      if found and v_told <> (r.facts ->> 'price')::bigint then
        r.about := r.about || ':' || (r.facts ->> 'price');
        r.facts := r.facts || jsonb_build_object('told', v_told);
      end if;
    end if;
    insert into public.notices as n (user_id, subscription_id, kind, about, section, send_at, facts)
    values (p_user, r.sub, r.kind, r.about, r.section, to_timestamp(r.send_at), r.facts)
    on conflict (subscription_id, kind, about) do update set status = 'planned', send_at = excluded.send_at, facts = excluded.facts
      where n.user_id = p_user and (n.status in ('planned', 'dropped') or (n.status = 'sending' and n.claimed_until < v_now));
    v_keys := v_keys || concat_ws(' ', r.sub, r.kind, r.about);
  end loop;

  update public.notices n set status = case when n.kind in ('reminder', 'early_reminder') and to_timestamp((n.facts -> 'when' ->> 'at')::bigint) <= v_now 
      and p_until ? n.subscription_id and coalesce((p_until ->> n.subscription_id)::bigint > (n.facts -> 'when' ->> 'at')::bigint, true) then 'missed' else 'dropped' end
  where n.user_id = p_user and (n.status = 'planned' or (n.status = 'sending' and n.claimed_until < v_now))
    and concat_ws(' ', n.subscription_id, n.kind, n.about) <> all (v_keys);

  -- A cooling-off cancellation ended the paid period: its credits end with it.
  update public.credit_grants g set expires_at = l.asked_at from public.leavings l
  where l.user_id = p_user and g.user_id = p_user and (l.done_at is not null)
    and exists (select 1 from jsonb_array_elements(l.refunds) paid where paid ->> 'invoice' = g.source) and g.expires_at > l.asked_at;
  return 'planned';
end $$;

-- One at a time. Whoever dies holding one loses it after two minutes.
create function public.claim_notice(p_user uuid, p_now bigint) returns table (id uuid, attempt int, kind text, facts jsonb)
language sql security definer set search_path = '' as $$
  update public.notices n set status = 'sending', attempt = n.attempt + 1, claimed_until = to_timestamp(p_now) + interval '2 minutes'
  where n.id = (select c.id from public.notices c where c.user_id = p_user and c.send_at <= to_timestamp(p_now)
      and (c.status = 'planned' or (c.status = 'sending' and c.claimed_until < to_timestamp(p_now)))
    order by c.send_at, c.kind limit 1 for update skip locked)
  returning n.id, n.attempt, n.kind, n.facts $$;

create function public.finish_notice(p_id uuid, p_attempt int, p_sent bigint) returns boolean language sql security definer set search_path = '' as $$
  update public.notices set status = 'sent', sent_at = to_timestamp(p_sent), claimed_until = null
  where id = p_id and status = 'sending' and attempt = p_attempt returning true $$;

-- People with something due. In random order, so accounts that fail every time can't block the others.
create function public.people_with_due_notices(p_now bigint, p_limit int) returns table (user_id uuid, stripe_customer_id text)
language sql security definer set search_path = '' as $$
  select a.user_id, a.stripe_customer_id from public.accounts a where not a.closing and a.stripe_customer_id is not null
    and exists (select 1 from public.notices n where n.user_id = a.user_id and n.send_at <= to_timestamp(p_now)
      and (n.status = 'planned' or (n.status = 'sending' and n.claimed_until < to_timestamp(p_now))))
  order by random() limit p_limit $$;

-- The first press counts; a second one gets the same job back.
create function public.start_leaving(p_user uuid, p_sub text, p_refunds jsonb, p_since bigint, p_now bigint) returns public.leavings
language plpgsql security definer set search_path = '' as $$
declare l public.leavings;
begin
  insert into public.leavings (subscription_id, user_id, refunds, since, asked_at) values (p_sub, p_user, p_refunds, to_timestamp(p_since), to_timestamp(p_now)) on conflict do nothing;
  select * into l from public.leavings where subscription_id = p_sub and user_id = p_user;
  return l;
end $$;
create function public.finish_leaving(p_sub text, p_now bigint) returns void language sql security definer set search_path = '' as $$
  update public.leavings set done_at = to_timestamp(p_now) where subscription_id = p_sub and done_at is null $$;

-- Only for the simulated Stripe: when it lets a month pass, everything written down so far moves back with its books.
create function public.shift_notices(p_user uuid, p_seconds bigint, p_letters jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v interval := make_interval(secs => p_seconds);
begin
  update public.notices n set send_at = n.send_at - v, sent_at = n.sent_at - v, claimed_until = n.claimed_until - v,
    facts = jsonb_set(n.facts, '{when}', w.moved), about = public.notice_about(n.kind, w.moved) || coalesce(substring(n.about from ':[0-9]+$'), '')
  from (select i.id, (select jsonb_object_agg(e.key, e.value::bigint - p_seconds) from jsonb_each_text(i.facts -> 'when') e) moved from public.notices i where i.user_id = p_user) w
  where w.id = n.id;
  update public.mailbox m set sent_at = m.sent_at - v, subject = coalesce(l.subject, m.subject), body = coalesce(l.text, m.body)
  from public.mailbox k left join jsonb_to_recordset(p_letters) l (id uuid, subject text, text text) on l.id = k.id
  where m.user_id = p_user and k.id = m.id;
end $$;

alter table public.notices enable row level security;
alter table public.mailbox enable row level security;
alter table public.leavings enable row level security;
revoke all on public.notices, public.mailbox, public.leavings from anon, authenticated;
grant all on public.notices, public.mailbox, public.leavings to service_role;
grant select on public.notices, public.mailbox to authenticated;
create policy "own notices" on public.notices for select to authenticated using (user_id = (select auth.uid()));
create policy "own mailbox" on public.mailbox for select to authenticated using (user_id = (select auth.uid()));

-- The download of one's own data now has the notices in it.
create or replace function public.export_my_data() returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'exported_at', now(),
    'account', (select to_jsonb(a) - 'sync_ticket' from public.accounts a where a.user_id = (select auth.uid())),
    'credits', (select coalesce(jsonb_agg(to_jsonb(g) - 'user_id'), '[]') from public.credit_grants g where g.user_id = (select auth.uid())),
    'ai_calls', (select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'status', status, 'at', created_at)), '[]') from public.credit_uses where user_id = (select auth.uid())),
    'history', (select coalesce(jsonb_agg(to_jsonb(l) - 'user_id'), '[]') from public.account_log l where l.user_id = (select auth.uid())),
    'notices', (select coalesce(jsonb_agg(jsonb_build_object('subject', m.subject, 'body', m.body, 'sent_at', m.sent_at) order by m.sent_at), '[]') from public.mailbox m where m.user_id = (select auth.uid())),
    'transcripts', (select coalesce(jsonb_agg(jsonb_build_object('title', t.title, 'created_at', t.created_at, 'passages',
        (select jsonb_agg(jsonb_build_object('asked', p.asked, 'asked_by', p.asked_by, 'speaker', p.speaker, 'said_at', p.said_at, 'body', p.body) order by p.position) from public.passages p where p.transcript_id = t.id))), '[]')
      from public.transcripts t where t.user_id = (select auth.uid())),
    'saved', (select coalesce(jsonb_agg(jsonb_build_object('body', p.body, 'note', s.note, 'saved_at', s.created_at)), '[]')
      from public.saved_passages s join public.passages p on p.id = s.passage_id where s.user_id = (select auth.uid()))) $$;

do $$ declare f text; begin
  foreach f in array array['notice_about(text, jsonb)', 'plan_notices(uuid, bigint, jsonb, jsonb, bigint)', 'claim_notice(uuid, bigint)', 'finish_notice(uuid, int, bigint)',
    'people_with_due_notices(bigint, int)', 'start_leaving(uuid, text, jsonb, bigint, bigint)', 'finish_leaving(text, bigint)', 'shift_notices(uuid, bigint, jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
