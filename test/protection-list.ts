// Each entry takes one protection out and names the test that must then fail. protections.ts runs them all.
export interface Protection {
  name: string;
  file: string;
  find: string;
  instead: string;
  suite: "credits" | "billing" | "access" | "deletion" | "demo" | "configure";
  test: string;
}
const C = "supabase/migrations/0002_credits.sql", B = "supabase/migrations/0003_billing.sql", S = "supabase/migrations/0001_schema.sql", D = "supabase/migrations/0004_demo.sql";
const p = (name: string, file: string, find: string, instead: string, suite: Protection["suite"], test: string): Protection => ({ name, file, find, instead, suite, test });

export const PROTECTIONS: Protection[] = [
  p("account row lock when a credit is held", C, "from public.accounts where user_id = p_user for update;\n  if not found or a.closing then return", "from public.accounts where user_id = p_user;\n  if not found or a.closing then return", "credits", "the last credit can't be held twice, and the loser gets a clear answer"),
  p("a finished request is answered from memory", C, "if u.status = 'settled' then return", "if false then return", "credits", "the same request sent twice costs one credit and gives the same answer"),
  p("a running request blocks its twin", C, "if u.status = 'reserved' then return", "if false then return", "credits", "a second tab with the same request waits instead of paying"),
  p("a request key belongs to one question", C, "if u.input_hash <> p_input_hash or u.kind <> p_kind then", "if false then", "credits", "a request key can't be reused for a different search"),
  p("credit returned after a failed call", "functions-src/ai.ts", `await rpc(deps.db, "return_credit", { p_use: held.use_id, p_attempt: held.attempt });`, "", "credits", "a failed AI call gives the credit back"),
  p("lost holds are found by the sweep", "functions-src/sweep.ts", `await rpc<number>(deps.db, "return_lost_holds")`, "0", "credits", "a crash during the call gives the credit back later"),
  p("no answer without a spent credit", C, "if not public.settle_use(p_use, p_attempt, hits) then return null; end if;", "perform public.settle_use(p_use, p_attempt, hits);", "credits", "an answer that comes after the credit went back is not handed out"),
  p("an old attempt can't settle a new one", C, "if not found or u.status <> 'reserved' or u.attempt <> p_attempt then return false; end if;\n  update public.credit_uses set status = 'settled'", "if not found or u.status <> 'reserved' then return false; end if;\n  update public.credit_uses set status = 'settled'", "credits", "a slow first try can't finish the second try's credit"),
  p("daily limit per person", C, "where d.calls < s.daily_calls_per_person", "", "credits", "daily limit per person"),
  p("daily limit for the app", C, "where d.calls < s.daily_calls_whole_app", "", "credits", "daily limit for the whole app stops everybody"),
  p("expiring credits first", C, "order by c.expires_at nulls last, c.id limit 1", "order by c.expires_at nulls first, c.id limit 1", "credits", "credits that expire are used before bought ones"),

  p("webhook signature", "functions-src/webhook.ts", "event = await deps.stripe.webhooks.constructEventAsync(await req.text(), signature, deps.env.webhookSecret);", "event = JSON.parse(await req.text());", "billing", "a message with a wrong signature is refused and changes nothing"),
  p("each event handled once", "functions-src/webhook.ts", `if (claim === "done") return json({ received: true, duplicate: true });`, "", "billing", "an event that was handled is not handled again"),
  p("one payment grants once", B, "on conflict (user_id, source) do update set revoked = excluded.revoked, expires_at = excluded.expires_at returning * into g;", "on conflict (user_id, source) do update set amount = c.amount + excluded.amount returning * into g;", "billing", "first payment switches Pro on and brings the credits once, however often the message comes"),
  p("a failed event may be tried again", B, "where e.status = 'failed' or (e.status", "where (e.status", "billing", "an event that failed is handled when Stripe sends it again"),
  p("older readings are refused", B, "if p_ticket <= a.sync_ticket then return jsonb_build_object('state', 'stale'); end if;", "", "billing", "a slow old reading of Stripe can't overwrite a newer one"),
  p("a declined card locks", B, "elsif b.status in ('past_due', 'unpaid', 'paused') then v_lock := 'payment_failed';", "elsif b.status in ('past_due', 'unpaid', 'paused') then v_plan := 'pro';", "billing", "renewal adds one period of credits; a declined card locks; paying unlocks"),
  p("a full refund locks", B, "if pay.paid > 0 and pay.refunded >= pay.paid then", "if false then", "billing", "full refund locks and takes unspent credits; partial refund changes nothing"),
  p("a refunded top-up takes its credits", B, "least(1.0, refunded::numeric / paid)", "0.0", "billing", "refund of a partly spent top-up: the refunded share goes, spent credits are written off and shown"),
  p("the sweep compares accounts with Stripe", "functions-src/sweep.ts", `const result = await syncAccount(deps, a.user_id, a.stripe_customer_id, "sweep");`, "const result = { changed: false }; void syncAccount;", "billing", "a lost message: the sweep finds it, repairs it and says so"),
  p("the sweep's secret", "functions-src/sweep.ts", `if (!(await sameSecret(req.headers.get("x-sweep-secret") ?? "", deps.env.sweepSecret)))`, "if (!sameSecret)", "billing", "the sweep needs its secret"),
  p("one customer for two tabs", "functions-src/billing.ts", "{ idempotencyKey: `customer:${userId}` }", "{}", "billing", "two tabs get one customer and one checkout page"),
  p("one checkout page for two tabs", "functions-src/billing.ts", "{ idempotencyKey: `checkout:${mode}:${userId}:${recent[0]?.id ?? \"first\"}` }", "{}", "billing", "two tabs get one customer and one checkout page"),
  p("Stripe is asked before a new checkout", "functions-src/billing.ts", `await syncAccount(deps, userId, customer, "person");`, "", "billing", "no second checkout while the first payment's message is still on its way"),
  p("an unknown customer is not a deleted one", "functions-src/lib/stripe.ts", "if (!found?.deleted) throw", "if (false) throw", "billing", "a wrong or expired Stripe key locks nobody"),

  p("own passages only", S, `create policy "own passages" on public.passages for select to authenticated using (user_id = (select auth.uid()));`, `create policy "own passages" on public.passages for select to authenticated using (true);`, "access", "Bob sees none of Ann's rows in any table"),
  p("own accounts only", S, `create policy "own account" on public.accounts for select to authenticated using (user_id = (select auth.uid()));`, `create policy "own account" on public.accounts for select to authenticated using (true);`, "access", "Bob sees none of Ann's rows in any table"),
  p("table rights start from nothing", S, "execute format('revoke all on public.%I from anon, authenticated', t);", "", "access", "signed out, every table is closed"),
  p("only own passages can be saved", S, "and exists (select 1 from public.passages p where p.id = passage_id and p.user_id = (select auth.uid())));", ");", "access", "Bob can't delete Ann's transcript, or save, change or remove her passages"),
  p("server functions are closed to people", B, "execute format('revoke all on function %s from public, anon, authenticated', f);", "", "access", "a person may call exactly these database functions, and no others"),
  p("search stays inside one account", C, "where p.user_id = v_user and p.embedding is not null", "where p.embedding is not null", "access", "Bob can't spend Ann's credits, search her text or index her transcript"),
  p("indexing checks the owner", "functions-src/ai.ts", `.eq("user_id", userId)`, "", "access", "Bob can't spend Ann's credits, search her text or index her transcript"),
  p("login is checked", "functions-src/lib/http.ts", `if (error || !data.user) throw new Refused(401, "signed_out", "Sign in first.");`, "if (error || !data.user) return {};", "access", "the AI function refuses missing, made-up and expired logins"),
  p("account stories are private", B, "if p_user is distinct from auth.uid() and not public.is_admin() then", "if false then", "access", "Bob can't read Ann's account story or the admin list; an admin can"),

  p("payments stop before anything is deleted", "functions-src/lib/deletion.ts", "if (job.stripe_customer_id) await stopAllPayments(deps.stripe, job.stripe_customer_id);", "void stopAllPayments;", "deletion", "deleting cancels the subscription, then removes the data and the login"),
  p("data waits for the cancel", B, "raise exception 'The subscription has to be cancelled first.';", "null;", "deletion", "data can't be deleted while the subscription may still be running"),
  p("the sweep resumes deletions", "functions-src/sweep.ts", "await continueDeletion(deps, job);", "void continueDeletion;", "deletion", "a crash after the data is gone still removes the login later"),
  p("a closing account can't spend", C, "if not found or a.closing then return jsonb", "if not found then return jsonb", "deletion", "if Stripe is down nothing is deleted yet, the account is closed, and the sweep finishes it"),
  p("open checkout pages are closed", "functions-src/lib/stripe.ts", "for (const s of open.data) {", "for (const s of [] as typeof open.data) {", "deletion", "an open checkout page is closed, so nobody pays for a deleted account"),
  p("a subscription cancelled twice is no error", "functions-src/lib/stripe.ts", "if (!missing(error)) throw error; // we listed", "throw error; // we listed", "deletion", "two cancellations at the same moment don't get in each other's way"),
  p("late payments of deleted people are cancelled", "functions-src/lib/sync.ts", `if (result.state === "gone" || result.closing) await stopAllPayments(deps.stripe, customer);`, "void stopAllPayments;", "deletion", "a payment that slips in after the deletion is cancelled when its message arrives"),

  p("new accounts per hour are capped", D, "where h.n < s.signups_per_hour", "", "demo", "new accounts per hour are capped for everybody, and deleting one makes no room"),
  p("the simulated books refuse a second change to the same thing", D, "where id = r.id and version = r.version", "where id = r.id", "demo", "one simulated checkout page can only be paid once, also from two tabs"),
  p("simulated steps are off when Stripe is real", "functions-src/simulated.ts", "if (!deps.simulated) throw", "if (false) throw", "demo", "with a Stripe key set, the simulated steps are switched off"),
  p("throwaway accounts are closed after a day", "functions-src/sweep.ts", `await rpc<number>(deps.db, "close_old_demos")`, "0", "demo", "a throwaway account signs in like any other and is gone after a day, subscription first"),
  p("only expired throwaway accounts are closed", D, "where demo_until < now() and not closing", "where demo_until is not null and not closing", "demo", "a throwaway account signs in like any other and is gone after a day, subscription first"),
  p("text per person is capped", C, "where user_id = a.user_id) + v_bytes > (case", "where user_id = a.user_id) - 1e9 > (case", "demo", "text is capped per person and for the whole app"),
  p("a thrown-away answer can't be asked for again", C, "if u.status = 'settled' and u.result is null then", "if false then", "demo", "stored search answers go after a day, and the old key can't be used for a free one"),
  p("a deleted transcript leaves stored answers", C, "where user_id = old.user_id and kind = 'search' and result @>", "where false and result @>", "demo", "a deleted transcript is gone from stored search answers too"),
  p("demo accounts per network address", D, "where d.n < (select demos_per_source from public.settings)", "", "demo", "one network address can't take all demo accounts of the hour, and is not stored"),
  p("the address header a visitor can write", "functions-src/demo.ts", `req.headers.get("cf-connecting-ip") ?? `, "", "demo", "a made-up forwarded address doesn't get around the cap for one network address"),
  p("simulated payments are not called Stripe's", B, "if a.stripe_customer_id like", "if false and a.stripe_customer_id like", "demo", "the history of a simulated plan never says that Stripe itself was involved"),
  p("simulated steps per day", D, "where d.n < (select simulated_steps_per_day from public.settings)", "", "demo", "simulated steps are capped per day"),
  p("simulated customers are no riddle to a real key", "functions-src/lib/stripe.ts", `if (customer.startsWith("cus_sim_")) return;`, "", "demo", "after a switch to a real key, simulated plans end and their accounts can still be deleted"),
  p("an old refund is looked up", "functions-src/lib/stripe.ts", "if (id && !charges.has(id)) charges.set(", "if (false && id) charges.set(", "billing", "a refund is not forgotten when a hundred payments follow it"),
  p("failing accounts wait their turn", "functions-src/sweep.ts", ".update({ checked_at: new Date().toISOString() })", ".update({ disputed: false })", "billing", "accounts that fail every check don't hold up the others"),
  p("checkouts of closing accounts are closed", "functions-src/billing.ts", "if (!still.data || still.data.closing) {", "if (false) {", "billing", "a checkout page made while the account is being deleted is closed again"),
  p("the clean-up never waits for a locked row", D, "interval '1 day' for update skip locked);", "interval '1 day' for update);", "demo", "clearing old answers skips a row somebody else is changing instead of waiting for it"),
  p("live Stripe keys are refused", "functions-src/lib/stripe.ts", "/^[a-z]+_test_/", "/^[a-z]+_/", "configure", "only Stripe test keys are accepted, of every kind"),
];
