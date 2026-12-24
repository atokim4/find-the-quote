-- Credits. One AI call costs one credit. The credit is held BEFORE the call and then spent or given back.
-- Every function here locks the account row first, so two tabs of one person queue up behind each other.

create function public.left_in(g public.credit_grants) returns int language sql immutable set search_path = '' as
$$ select greatest(0, g.amount - g.revoked - g.spent - g.held) $$;

-- Gives back credits whose call never came back (crash, timeout).
create function public.return_lost_holds(p_user uuid default null) returns int
language plpgsql security definer set search_path = '' as $$
declare u record; n int := 0;
begin
  -- Without a person: skip accounts that are busy right now, the next sweep gets them.
  for u in select a.user_id from public.accounts a where (p_user is null or a.user_id = p_user)
      and exists (select 1 from public.credit_uses c where c.user_id = a.user_id and c.status = 'reserved' and c.held_until < clock_timestamp())
      order by a.user_id for update skip locked loop
    with lost as (
      update public.credit_uses set status = 'returned', finished_at = clock_timestamp()
      where user_id = u.user_id and status = 'reserved' and held_until < clock_timestamp() returning grant_id
    ), per_grant as (select grant_id, count(*)::int c from lost group by grant_id),
    given_back as (update public.credit_grants g set held = g.held - p.c from per_grant p where g.id = p.grant_id returning p.c)
    select n + coalesce(sum(c), 0) into n from given_back;
  end loop;
  return n;
end $$;

-- Answers: {"state": "go", "use_id"} call the AI now
--          {"state": "done", "result"} paid for earlier with the same key, here it is again
--          {"state": "busy"} the same key is being worked on
--          {"state": "refused", "why": no_credits | daily_limit | app_limit | closing | key_reused}
create function public.reserve_credit(p_user uuid, p_key text, p_kind text, p_input_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare a public.accounts; s public.settings; u public.credit_uses; g public.credit_grants; today date := (now() at time zone 'utc')::date; n int;
begin
  select * into a from public.accounts where user_id = p_user for update;
  if not found or a.closing then return jsonb_build_object('state', 'refused', 'why', 'closing'); end if;
  select * into s from public.settings;
  perform public.return_lost_holds(p_user);

  select * into u from public.credit_uses where user_id = p_user and request_key = p_key;
  if found then
    if u.input_hash <> p_input_hash or u.kind <> p_kind then return jsonb_build_object('state', 'refused', 'why', 'key_reused'); end if;
    -- Old answers are thrown away after a day (0004); their keys stay used.
    if u.status = 'settled' and u.result is null then return jsonb_build_object('state', 'refused', 'why', 'key_reused'); end if;
    if u.status = 'settled' then return jsonb_build_object('state', 'done', 'result', u.result); end if;
    if u.status = 'reserved' then return jsonb_build_object('state', 'busy'); end if;
  end if;

  if a.plan = 'free' then
    insert into public.credit_grants (user_id, kind, source, amount, expires_at)
    values (p_user, 'free', 'free:' || to_char(today, 'YYYY-MM'), s.free_credits, date_trunc('month', today::timestamp) at time zone 'utc' + interval '1 month')
    on conflict (user_id, source) do nothing;
  end if;

  -- Credits that expire first go first; bought ones never expire and go last.
  select * into g from public.credit_grants c
  where c.user_id = p_user and (c.expires_at is null or c.expires_at > now()) and public.left_in(c) > 0
  order by c.expires_at nulls last, c.id limit 1;
  if not found then return jsonb_build_object('state', 'refused', 'why', 'no_credits'); end if;

  -- The caps count calls started, not calls that worked: they protect the server, not the wallet.
  insert into public.daily_calls as d values (today, p_user, 1)
  on conflict (day, user_id) do update set calls = d.calls + 1 where d.calls < s.daily_calls_per_person returning calls into n;
  if n is null then return jsonb_build_object('state', 'refused', 'why', 'daily_limit'); end if;
  insert into public.daily_calls_app as d values (today, 1)
  on conflict (day) do update set calls = d.calls + 1 where d.calls < s.daily_calls_whole_app returning calls into n;
  if n is null then
    update public.daily_calls set calls = calls - 1 where day = today and user_id = p_user;
    return jsonb_build_object('state', 'refused', 'why', 'app_limit');
  end if;

  update public.credit_grants set held = held + 1 where id = g.id;
  insert into public.credit_uses as c (user_id, request_key, input_hash, kind, status, grant_id, held_until)
  values (p_user, p_key, p_input_hash, p_kind, 'reserved', g.id, clock_timestamp() + make_interval(secs => s.hold_seconds))
  on conflict (user_id, request_key) do update set status = 'reserved', grant_id = excluded.grant_id, held_until = excluded.held_until,
    attempt = c.attempt + 1, finished_at = null
  returning * into u;
  return jsonb_build_object('state', 'go', 'use_id', u.id, 'attempt', u.attempt);
end $$;

-- Spends the held credit. False means the hold ran out and was given back: the caller must not hand out the result.
create function public.settle_use(p_use uuid, p_attempt int, p_result jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare u public.credit_uses;
begin
  perform 1 from public.accounts a join public.credit_uses c on c.user_id = a.user_id where c.id = p_use for update of a;
  select * into u from public.credit_uses where id = p_use;
  if not found or u.status <> 'reserved' or u.attempt <> p_attempt then return false; end if;
  update public.credit_uses set status = 'settled', result = p_result, finished_at = clock_timestamp() where id = p_use;
  update public.credit_grants set held = held - 1, spent = spent + 1 where id = u.grant_id;
  return true;
end $$;

create function public.return_credit(p_use uuid, p_attempt int) returns boolean
language plpgsql security definer set search_path = '' as $$
declare u public.credit_uses;
begin
  perform 1 from public.accounts a join public.credit_uses c on c.user_id = a.user_id where c.id = p_use for update of a;
  select * into u from public.credit_uses where id = p_use;
  if not found or u.status <> 'reserved' or u.attempt <> p_attempt then return false; end if;
  update public.credit_uses set status = 'returned', finished_at = clock_timestamp() where id = p_use;
  update public.credit_grants set held = held - 1 where id = u.grant_id;
  return true;
end $$;

-- Search: spend the credit and read the passages in one transaction. No spend, no passages.
create function public.settle_search(p_use uuid, p_attempt int, p_embedding text, p_transcript uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_user uuid; hits jsonb;
begin
  select user_id into v_user from public.credit_uses where id = p_use;
  select coalesce(jsonb_agg(to_jsonb(h) order by h.score desc), '[]') into hits from (
    select p.id, p.transcript_id, t.title, p.position, t.passages,
      p.speaker, p.said_at, p.body, p.asked, p.asked_by,
      round((1 - (p.embedding operator(extensions.<=>) p_embedding::extensions.vector))::numeric, 4) as score
    from public.passages p join public.transcripts t on t.id = p.transcript_id
    where p.user_id = v_user and p.embedding is not null and (p_transcript is null or p.transcript_id = p_transcript)
    order by p.embedding operator(extensions.<=>) p_embedding::extensions.vector limit 5) h;
  if not public.settle_use(p_use, p_attempt, hits) then return null; end if;
  return hits;
end $$;

-- Indexing: spend the credit and store the vectors in one transaction.
create function public.settle_index(p_use uuid, p_attempt int, p_vectors jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_user uuid;
begin
  if not public.settle_use(p_use, p_attempt, to_jsonb(jsonb_array_length(p_vectors))) then return false; end if;
  select user_id into v_user from public.credit_uses where id = p_use;
  update public.passages p set embedding = (v ->> 'embedding')::extensions.vector
  from jsonb_array_elements(p_vectors) v where p.id = (v ->> 'id')::bigint and p.user_id = v_user;
  return true;
end $$;

-- Called by the person. Text only; vectors come later, eight passages per credit.
create function public.add_transcript(p_title text, p_passages jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare a public.accounts; s public.settings; v_id uuid; v_bytes int; n int := jsonb_array_length(p_passages);
begin
  select * into a from public.accounts where user_id = auth.uid() for update;
  if not found or a.closing then raise exception 'This account is closed.' using errcode = 'P0001'; end if;
  if n < 1 or n > 400 then raise exception 'A transcript needs between 1 and 400 passages.' using errcode = 'P0001'; end if;
  if (select count(*) from public.transcripts where user_id = a.user_id) >= (case a.plan when 'pro' then 100 else 3 end) then
    raise exception 'Your plan is full. Delete a transcript or move to Pro.' using errcode = 'P0001'; end if;
  select * into s from public.settings;
  select n * 2000 + coalesce(sum(octet_length(p ->> 'body') + coalesce(octet_length(p ->> 'asked'), 0)), 0) into v_bytes from jsonb_array_elements(p_passages) p;
  if (select coalesce(sum(bytes), 0) from public.transcripts where user_id = a.user_id) + v_bytes > (case a.plan when 'pro' then s.bytes_pro else s.bytes_free end) then
    raise exception 'That is more text than your plan holds. Delete a transcript or add a shorter one.' using errcode = 'P0001'; end if;
  if (select coalesce(sum(bytes), 0) from public.transcripts) + v_bytes > s.bytes_whole_app then
    raise exception 'This demo is full right now. Old accounts are cleared all the time, so try again later.' using errcode = 'P0001'; end if;
  insert into public.transcripts (user_id, title, passages, bytes) values (a.user_id, trim(p_title), n, v_bytes) returning id into v_id;
  insert into public.passages (transcript_id, user_id, position, speaker, said_at, body, asked, asked_by)
  select v_id, a.user_id, i, nullif(trim(p ->> 'speaker'), ''), nullif(trim(p ->> 'said_at'), ''), trim(p ->> 'body'),
    nullif(trim(p ->> 'asked'), ''), nullif(trim(p ->> 'asked_by'), '')
  from jsonb_array_elements(p_passages) with ordinality x (p, i);
  return v_id;
end $$;

-- Answers to earlier searches hold passages too. When a transcript goes, they go with it.
create function public.forget_answers() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.credit_uses set result = null
  where user_id = old.user_id and kind = 'search' and result @> jsonb_build_array(jsonb_build_object('transcript_id', old.id));
  return old;
end $$;
create trigger forget_answers after delete on public.transcripts for each row execute function public.forget_answers();

create function public.my_credits() returns table (kind text, left_over int, total int, expires_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select g.kind, public.left_in(g), g.amount - g.revoked, g.expires_at from public.credit_grants g
  where g.user_id = (select auth.uid()) and (g.expires_at is null or g.expires_at > now()) order by g.expires_at nulls last, g.id $$;
