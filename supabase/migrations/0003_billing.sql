-- Plan state. The app never trusts the content or the order of Stripe's messages: a message only means "look again".
-- Each look takes a ticket BEFORE reading Stripe. A reading with an older ticket than the one applied last is refused,
-- and the caller reads again. So a slow, old reading can't overwrite a newer one.

create function public.take_ticket() returns bigint language sql security definer set search_path = '' as
$$ select nextval('public.sync_tickets') $$;

create function public.claim_event(p_id text, p_type text, p_customer text) returns text
language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  insert into public.stripe_events as e (id, type, customer_id, status, working_until)
  values (p_id, p_type, p_customer, 'working', clock_timestamp() + interval '60 seconds')
  on conflict (id) do update set status = 'working', attempts = e.attempts + 1, working_until = excluded.working_until
    where e.status = 'failed' or (e.status = 'working' and e.working_until < clock_timestamp())
  returning 'go' into v;
  if v is null then select case status when 'done' then 'done' else 'busy' end into v from public.stripe_events where id = p_id; end if;
  return v;
end $$;

create function public.finish_event(p_id text, p_status text, p_note text) returns void
language sql security definer set search_path = '' as $$
  update public.stripe_events set status = p_status, note = left(p_note, 300), finished_at = clock_timestamp() where id = p_id and status = 'working' $$;

-- First one wins; both tabs get the same customer back.
create function public.link_customer(p_user uuid, p_customer text) returns text
language sql security definer set search_path = '' as $$
  update public.accounts set stripe_customer_id = coalesce(stripe_customer_id, p_customer) where user_id = p_user and not closing returning stripe_customer_id $$;

create function public.log_change(p_user uuid, p_cause text, p_event text, p_change text, p_detail jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.account_log (user_id, cause, event_type, change, detail) values (p_user, p_cause, p_event, p_change, p_detail) $$;

-- p_seen is what Stripe says right now (built by readStripe in functions-src/lib/stripe.ts):
--   subs:     [{id, status, created, period_end, cancels_at}]
--   invoices: [{id, sub, created, period_end, paid, refunded, disputed}]     paid ones only; refunded null = not looked up
--   topups:   [{id, credits, paid, refunded, disputed}]
-- Rules:
--   * Pro needs a subscription that is active, and whose newest payment was not fully refunded.
--   * Each paid period brings credits once. They last until the period ends plus a few hours.
--   * Full refund of a period: its unspent credits go. Partial refund: nothing changes.
--   * Refund of a top-up: the same share of its credits goes, rounded up. What was already spent is written off:
--     it is shown on the admin page and never taken from credits the person paid for separately.
--   * Cancelling ends Pro but leaves the credits that were paid for until they run out.
create function public.apply_billing(p_user uuid, p_ticket bigint, p_seen jsonb, p_cause text, p_event text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts; s public.settings; b record; pay record; r record; old public.credit_grants; g public.credit_grants;
  v_plan text := 'free'; v_lock text; v_live int; v_take int;
begin
  select * into a from public.accounts where user_id = p_user for update;
  if not found then return jsonb_build_object('state', 'gone'); end if;
  if p_ticket <= a.sync_ticket then return jsonb_build_object('state', 'stale'); end if;
  select * into s from public.settings;

  select x.* into b from jsonb_to_recordset(p_seen -> 'subs') x (id text, status text, created bigint, period_end bigint, cancels_at bigint)
  order by case when status in ('active', 'trialing') then 0 when status in ('past_due', 'unpaid', 'paused') then 1 when status = 'incomplete' then 2 else 3 end, created desc limit 1;
  select count(*) into v_live from jsonb_to_recordset(p_seen -> 'subs') x (status text) where status in ('active', 'trialing', 'past_due', 'unpaid', 'paused');
  select x.* into pay from jsonb_to_recordset(p_seen -> 'invoices') x (sub text, created bigint, paid int, refunded int)
  where x.sub = b.id order by created desc limit 1;

  if b.id is null then v_lock := case when a.subscription_id is not null then 'ended' end;
  elsif b.status in ('active', 'trialing') then
    if pay.paid > 0 and pay.refunded >= pay.paid then v_lock := 'refunded'; else v_plan := 'pro'; end if;
  elsif b.status in ('past_due', 'unpaid', 'paused') then v_lock := 'payment_failed';
  elsif b.status = 'incomplete' then v_lock := 'not_paid_yet';
  else v_lock := 'ended'; end if;

  if a.plan <> v_plan or a.lock_reason is distinct from v_lock then
    perform public.log_change(p_user, p_cause, p_event, 'plan', jsonb_build_object('from', a.plan, 'to', v_plan, 'why', v_lock)); end if;
  if a.cancels_at is distinct from to_timestamp(b.cancels_at) and v_live > 0 then
    perform public.log_change(p_user, p_cause, p_event, case when b.cancels_at is null then 'cancel_withdrawn' else 'cancel_planned' end,
      jsonb_build_object('at', to_timestamp(coalesce(b.cancels_at, extract(epoch from a.cancels_at)::bigint)))); end if;
  if v_live > 1 and v_live <> a.duplicate_subscriptions + 1 then
    perform public.log_change(p_user, p_cause, p_event, 'duplicate_subscription', jsonb_build_object('live', v_live)); end if;

  for r in
    select id, 'pro' as kind, s.pro_credits as amount, to_timestamp(period_end) + make_interval(hours => s.late_payment_hours) as expires_at,
      case when refunded is null then null when refunded >= paid then 1.0 else 0.0 end as share
    from jsonb_to_recordset(p_seen -> 'invoices') x (id text, period_end bigint, paid int, refunded int) where paid > 0
    union all
    select id, 'topup', credits, null, least(1.0, refunded::numeric / paid)
    from jsonb_to_recordset(p_seen -> 'topups') x (id text, credits int, paid int, refunded int) where paid > 0
  loop
    select * into old from public.credit_grants where user_id = p_user and source = r.id;
    v_take := coalesce(ceil(coalesce(old.amount, r.amount) * r.share), old.revoked, 0);  -- refund not known this time: keep what we knew
    insert into public.credit_grants as c (user_id, kind, source, amount, revoked, expires_at)
    values (p_user, r.kind, r.id, r.amount, v_take, r.expires_at)
    on conflict (user_id, source) do update set revoked = excluded.revoked, expires_at = excluded.expires_at returning * into g;
    if old.id is null then
      perform public.log_change(p_user, p_cause, p_event, 'credits_added', jsonb_build_object('kind', r.kind, 'credits', g.amount)); end if;
    if g.revoked > coalesce(old.revoked, 0) then
      perform public.log_change(p_user, p_cause, p_event, 'credits_taken_back', jsonb_build_object('kind', r.kind,
        'refunded', g.revoked - coalesce(old.revoked, 0), 'written_off', greatest(0, g.revoked + g.spent + g.held - g.amount))); end if;
  end loop;

  update public.accounts set plan = v_plan, lock_reason = v_lock, subscription_id = coalesce(b.id, a.subscription_id), subscription_status = b.status,
    period_end = to_timestamp(b.period_end), cancels_at = to_timestamp(b.cancels_at), duplicate_subscriptions = greatest(0, v_live - 1),
    disputed = exists (select 1 from jsonb_to_recordset((p_seen -> 'invoices') || (p_seen -> 'topups')) x (disputed boolean) where disputed),
    sync_ticket = p_ticket, synced_at = clock_timestamp()
  where user_id = p_user;

  return jsonb_build_object('state', 'applied', 'plan', v_plan,
    'changed', a.plan <> v_plan or a.lock_reason is distinct from v_lock, 'closing', a.closing);
end $$;

-- Account deletion, step by step. Each step can be repeated; the sweep picks up what stopped halfway.
create function public.start_deletion(p_user uuid) returns public.deletions
language plpgsql security definer set search_path = '' as $$
declare a public.accounts; d public.deletions;
begin
  update public.accounts set closing = true where user_id = p_user returning * into a;
  if found then insert into public.deletions (user_id, stripe_customer_id) values (p_user, a.stripe_customer_id) on conflict do nothing; end if;
  select * into d from public.deletions where user_id = p_user;
  return d;
end $$;

create function public.delete_account_data(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if (select step from public.deletions where user_id = p_user) is distinct from 'delete_data' then
    raise exception 'The subscription has to be cancelled first.'; end if;
  delete from public.accounts where user_id = p_user;  -- everything else goes with it
  update public.deletions set step = 'delete_login' where user_id = p_user;
end $$;

create function public.export_my_data() returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'exported_at', now(),
    'account', (select to_jsonb(a) - 'sync_ticket' from public.accounts a where a.user_id = (select auth.uid())),
    'credits', (select coalesce(jsonb_agg(to_jsonb(g) - 'user_id'), '[]') from public.credit_grants g where g.user_id = (select auth.uid())),
    'ai_calls', (select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'status', status, 'at', created_at)), '[]') from public.credit_uses where user_id = (select auth.uid())),
    'history', (select coalesce(jsonb_agg(to_jsonb(l) - 'user_id'), '[]') from public.account_log l where l.user_id = (select auth.uid())),
    'transcripts', (select coalesce(jsonb_agg(jsonb_build_object('title', t.title, 'created_at', t.created_at, 'passages',
        (select jsonb_agg(jsonb_build_object('asked', p.asked, 'asked_by', p.asked_by, 'speaker', p.speaker, 'said_at', p.said_at, 'body', p.body) order by p.position) from public.passages p where p.transcript_id = t.id))), '[]')
      from public.transcripts t where t.user_id = (select auth.uid())),
    'saved', (select coalesce(jsonb_agg(jsonb_build_object('body', p.body, 'note', s.note, 'saved_at', s.created_at)), '[]')
      from public.saved_passages s join public.passages p on p.id = s.passage_id where s.user_id = (select auth.uid()))) $$;

create function public.is_admin() returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.admins where user_id = (select auth.uid())) $$;

-- Why is this account the way it is, in plain English. For admins, and for a person about themselves.
create function public.explain_account(p_user uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.accounts; now_text text; todo text; lines jsonb; off int; answer jsonb;
begin
  if p_user is distinct from auth.uid() and not public.is_admin() then raise exception 'Only an admin can look at another account.' using errcode = '42501'; end if;
  select * into a from public.accounts where user_id = p_user;
  if not found then return null; end if;
  now_text := case
    when a.closing then 'This account is being deleted.'
    when a.plan = 'pro' and a.cancels_at is not null then 'Pro until ' || to_char(a.cancels_at at time zone 'utc', 'FMDD Mon YYYY') || ', then Free. The subscription was cancelled.'
    when a.plan = 'pro' then 'Pro and paid.'
    when a.lock_reason = 'payment_failed' then 'Locked: Stripe could not charge the card for the current period.'
    when a.lock_reason = 'refunded' then 'Locked: the latest payment was refunded in full.'
    when a.lock_reason = 'ended' then 'Free: the subscription has ended.'
    when a.lock_reason = 'not_paid_yet' then 'Free: a subscription was started but the first payment has not gone through.'
    else 'Free: no subscription yet.' end;
  todo := case
    when a.duplicate_subscriptions > 0 then 'Two or more subscriptions are being paid at once. Cancel the extra one in Stripe and refund it.'
    when a.disputed then 'A payment is disputed. Answer the dispute in Stripe; the app changes nothing by itself.'
    when a.lock_reason = 'payment_failed' then 'Nothing to fix in the app. It unlocks by itself once the card is charged.'
    when a.lock_reason = 'refunded' then 'It unlocks by itself with the next paid invoice. To end the subscription, cancel it in Stripe.' end;
  select sum(greatest(0, revoked + spent + held - amount)) into off from public.credit_grants where user_id = p_user;
  select coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'text',
    case l.change
      when 'plan' then case when l.detail ->> 'to' = 'pro' then 'Pro was switched on' else case l.detail ->> 'why'
          when 'payment_failed' then 'Locked because the card was declined' when 'refunded' then 'Locked because the payment was refunded in full'
          when 'ended' then 'Moved to Free because the subscription ended' when 'not_paid_yet' then 'Subscription started, first payment still open' else 'Moved to Free' end end
      when 'credits_added' then (l.detail ->> 'credits') || case l.detail ->> 'kind' when 'topup' then ' bought credits were added' else ' credits were added for a paid period' end
      when 'credits_taken_back' then (l.detail ->> 'refunded') || ' credits were taken back after a refund'
          || case when (l.detail ->> 'written_off')::int > 0 then ' (' || (l.detail ->> 'written_off') || ' of them were already used and written off)' else '' end
      when 'cancel_planned' then 'Cancelled; Pro runs until ' || to_char((l.detail ->> 'at')::timestamptz at time zone 'utc', 'FMDD Mon YYYY')
      when 'cancel_withdrawn' then 'The cancellation was taken back'
      when 'duplicate_subscription' then 'A second live subscription showed up'
      else l.change end
    || case l.cause when 'sweep' then '. Stripe''s message never arrived; the regular check against Stripe found and fixed it.'
        when 'webhook' then '. Told by Stripe (' || coalesce(l.event_type, '?') || ').' else '. Found by looking it up from the billing page.' end) order by l.id desc), '[]')
  into lines from (select * from public.account_log where user_id = p_user order by id desc limit 30) l;
  answer := jsonb_build_object('now', now_text, 'todo', todo, 'written_off_credits', coalesce(off, 0), 'last_checked', a.synced_at, 'history', lines);
  -- Nobody should read "Told by Stripe" about a payment that Stripe never saw.
  if a.stripe_customer_id like 'cus\_sim\_%' then return replace(answer::text, 'Stripe', 'Simulated Stripe')::jsonb; end if;
  return answer;
end $$;

create function public.admin_accounts() returns table (user_id uuid, plan text, lock_reason text, closing boolean, synced_at timestamptz, needs_attention boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only admins can see this page.' using errcode = '42501'; end if;
  return query select a.user_id, a.plan, a.lock_reason, a.closing, a.synced_at,
      a.duplicate_subscriptions > 0 or a.disputed or coalesce(a.lock_reason in ('payment_failed', 'refunded'), false)
    from public.accounts a order by 6 desc, a.created_at desc limit 200;
end $$;

-- Functions are callable by everyone unless told otherwise. Start from nobody, then open the few a person may call.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
grant execute on function public.left_in(public.credit_grants), public.my_credits(), public.export_my_data(), public.add_transcript(text, jsonb),
  public.is_admin(), public.explain_account(uuid), public.admin_accounts() to authenticated;
