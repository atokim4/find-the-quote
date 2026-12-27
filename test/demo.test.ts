// The public demo: throwaway accounts, the cap on new ones, and the simulated Stripe with its own books in the database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { signJwt, startStack, type Stack } from "../dev/stack.ts";
import { handleAccount } from "../functions-src/account.ts";
import { handleAi } from "../functions-src/ai.ts";
import { handleBilling } from "../functions-src/billing.ts";
import { handleDemo } from "../functions-src/demo.ts";
import { simulatedStripe } from "../functions-src/lib/simulated-stripe.ts";
import type { Deps } from "../functions-src/lib/types.ts";
import { handleSimulated } from "../functions-src/simulated.ts";
import { handleSweep } from "../functions-src/sweep.ts";
import { handleWebhook } from "../functions-src/webhook.ts";
import { FakeStripe } from "./fake-stripe.ts";
import { makeDeps, SWEEP_SECRET } from "./kit.ts";

let stack: Stack, deps: Deps;
before(async () => {
  stack = await startStack();
  deps = makeDeps(stack, null as never);
  deps.stripe = simulatedStripe(deps.db, deps.env.appUrl);
  deps.simulated = { deliver: async (body, signature) => (await handleWebhook(new Request("http://local/", { method: "POST", headers: { "stripe-signature": signature }, body }), deps)).status };
});
after(() => stack.stop());

type Handler = (q: Request, d: Deps) => Promise<Response>;
const post = async (handler: Handler, body: object, headers: Record<string, string> = {}, d = deps) => {
  const res = await handler(new Request("http://local/", { method: "POST", headers, body: JSON.stringify(body) }), d);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const sweep = () => post(handleSweep, {}, { "x-sweep-secret": SWEEP_SECRET });
const row = async (q: string, args: unknown[]) => (await stack.sql.query(q, args)).rows[0];

async function visitor() {
  const { body: login } = await post(handleDemo, { action: "start" });
  const { data, error } = await deps.db.auth.admin.listUsers({ perPage: 1000 });
  if (error) throw error;
  const user = data.users.find((u) => u.email === login.email)!.id;
  const now = Math.floor(Date.now() / 1000);
  const authorization = `Bearer ${signJwt({ sub: user, role: "authenticated", aud: "authenticated", email: login.email, iat: now, exp: now + 3600 }, stack.jwtSecret)}`;
  const me = {
    user, login,
    call: (h: Handler, body: object, d = deps) => post(h, body, { authorization }, d),
    look: async () => (await me.call(handleSimulated, { action: "look" })).body,
    step: (step: string, more: object = {}) => me.call(handleSimulated, { action: "do", step, ...more }),
    async checkout(action: "subscribe" | "topup") {
      return ((await me.call(handleBilling, { action })).body.url as string).split("/").at(-1)!;
    },
    async pay(action: "subscribe" | "topup", more: object = {}) {
      return me.step("pay", { target: await me.checkout(action), ...more });
    },
    account: () => row("select * from public.accounts where user_id = $1", [user]),
    credits: async () => (await row("select coalesce(sum(public.left_in(g)), 0)::int n from public.credit_grants g where user_id = $1 and kind <> 'free'", [user])).n as number,
  };
  return me;
}

test("a simulated plan goes through checkout, renewal, a declined card, a new card and a planned end", async () => {
  const v = await visitor();
  const paid = await v.pay("subscribe");
  assert.deepEqual(paid.body.messages.map((m: { answer: number }) => m.answer), [200, 200, 200]);
  assert.deepEqual([(await v.account()).plan, await v.credits()], ["pro", 500]);

  assert.equal((await v.step("month_paid")).status, 200);
  assert.deepEqual([(await v.account()).plan, await v.credits()], ["pro", 1000]);
  const oldest = await row("select expires_at from public.credit_grants where user_id = $1 order by id limit 1", [v.user]);
  assert.ok(oldest.expires_at.getTime() - Date.now() < 3.1 * 3600_000, "last month's credits are about to run out");

  await v.step("month_declined");
  assert.deepEqual([(await v.account()).plan, (await v.account()).lock_reason, await v.credits()], ["free", "payment_failed", 1000]);
  await v.step("card_replaced");
  assert.deepEqual([(await v.account()).plan, await v.credits()], ["pro", 1500]);

  await v.step("cancel_later");
  assert.ok((await v.account()).cancels_at);
  await v.step("cancel_undo");
  assert.equal((await v.account()).cancels_at, null);
  await v.step("cancel_later");
  await v.step("month_paid");
  assert.deepEqual([(await v.account()).plan, (await v.account()).lock_reason], ["free", "ended"]);
});

test("letting half a year pass brings one reminder, dated seven days before the payment it is about", async () => {
  const v = await visitor();
  await v.pay("subscribe");
  const said = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" }).format(at * 1000);
  for (const reminders of [1, 2]) {
    assert.equal((await v.step("half_year")).status, 200);
    const { rows } = await stack.sql.query(`select m.subject, m.body, to_timestamp((n.facts -> 'when' ->> 'at')::bigint)::date - m.sent_at::date as ahead, n.facts -> 'when' ->> 'at' as at
      from public.mailbox m join public.notices n on n.id = m.id where m.user_id = $1 order by m.sent_at`, [v.user]);
    assert.deepEqual(rows.map((r) => r.ahead), Array(reminders).fill(7));
    for (const r of rows) {
      assert.equal(r.subject, `Reminder: $9 will be taken for Find the quote Pro on ${said(Number(r.at))}`);
      assert.match(r.body, /at least \$9 every month\./);
      // A month here is 30 days, and the letter has to say the day the simulated books will use.
      assert.ok(r.body.includes(`The next payment is on ${said(Number(r.at) + 30 * 86_400)}.`), r.body);
    }
  }
});

test("a simulated message that gets lost is found by the sweep", async () => {
  const v = await visitor();
  const { body } = await v.pay("subscribe", { lose: true });
  assert.ok(body.messages.every((m: { answer: number | null }) => m.answer === null));
  assert.equal((await v.account()).plan, "free");
  await sweep();
  assert.equal((await v.account()).plan, "pro");
});

test("simulated refunds: half a top-up takes half its credits, a full plan refund locks", async () => {
  const v = await visitor();
  await v.pay("topup");
  assert.equal(await v.credits(), 200);
  const topup = (await v.look()).payments[0];
  await v.step("refund_half", { target: topup.id });
  assert.equal(await v.credits(), 100);
  await v.pay("subscribe");
  await v.step("refund_full", { target: (await v.look()).payments[0].id });
  assert.deepEqual([(await v.account()).lock_reason, await v.credits()], ["refunded", 100]);
});

test("one simulated checkout page can only be paid once, also from two tabs", async () => {
  const v = await visitor();
  const [a, b] = await Promise.all([v.checkout("topup"), v.checkout("topup")]);
  assert.equal(a, b);
  const codes = (await Promise.all(Array.from({ length: 6 }, () => v.step("pay", { target: a })))).map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 409, 409, 409, 409, 409]);
  assert.equal(await v.credits(), 200);
});

test("nobody can see or pay with someone else's simulated checkout", async () => {
  const [ann, bob] = [await visitor(), await visitor()];
  const session = await ann.checkout("topup");
  await bob.checkout("topup");
  assert.equal((await bob.step("pay", { target: session })).status, 409);
  assert.ok(!JSON.stringify(await bob.look()).includes(session));
  assert.equal((await post(handleSimulated, { action: "look" })).status, 401);
});

test("with a Stripe key set, the simulated steps are switched off", async () => {
  const v = await visitor();
  const id = await v.checkout("topup");
  assert.equal((await v.call(handleSimulated, { action: "do", step: "pay", target: id }, { ...deps, simulated: null })).status, 404);
  assert.equal(await v.credits(), 0);
  assert.equal((await post(handleDemo, { action: "info" }, {}, { ...deps, simulated: null })).body.payments, "stripe_test");
  assert.equal((await post(handleDemo, { action: "info" })).body.payments, "simulated");
});

test("a throwaway account signs in like any other and is gone after a day, subscription first", async () => {
  const v = await visitor();
  const res = await fetch(`${stack.url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: stack.anonKey, "content-type": "application/json" }, body: JSON.stringify(v.login) });
  assert.equal(res.status, 200);
  await v.pay("subscribe");
  const customer = (await v.account()).stripe_customer_id;
  await sweep();
  assert.equal((await v.account())?.plan, "pro", "still there on the first day");
  await stack.sql.query("update public.accounts set demo_until = now() - interval '1 minute' where user_id = $1", [v.user]);
  await sweep();
  assert.equal(await v.account(), undefined);
  assert.equal((await row("select count(*)::int n from auth.users where id = $1", [v.user])).n, 0);
  assert.equal((await row("select data ->> 'status' s from public.simulated_objects where customer = $1 and kind = 'subscription'", [customer])).s, "canceled");
  await stack.sql.query("update public.deletions set finished_at = now() - interval '2 days' where user_id = $1", [v.user]);
  await sweep();
  assert.equal((await row("select count(*)::int n from public.simulated_objects where customer = $1", [customer])).n, 0);
});

test("an account made with an email lasts two weeks, not a day", async () => {
  const { data } = await deps.db.auth.admin.createUser({ email: "someone@example.com", password: "sample-pass-1", email_confirm: true });
  const { demo_until } = await row("select demo_until from public.accounts where user_id = $1", [data.user!.id]);
  assert.ok(demo_until.getTime() - Date.now() > 13 * 86_400_000);
});

test("new accounts per hour are capped for everybody, and deleting one makes no room", async () => {
  const v = await visitor();
  const used = (await row("select n from public.signups order by hour desc limit 1", [])).n as number;
  await stack.sql.query("update public.settings set signups_per_hour = $1", [used + 2]);
  try {
    const codes = (await Promise.all(Array.from({ length: 6 }, () => post(handleDemo, { action: "start" })))).map((r) => r.status).sort();
    assert.deepEqual(codes, [200, 200, 429, 429, 429, 429]);
    assert.equal((await v.call(handleAccount, { action: "delete", confirm: "delete my account" })).body.state, "deleted");
    assert.equal((await post(handleDemo, { action: "start" })).body.code, "signups_full");
    const own = await fetch(`${stack.url}/auth/v1/signup`, { method: "POST", headers: { apikey: stack.anonKey, "content-type": "application/json" }, body: JSON.stringify({ email: "late@example.com", password: "sample-pass-1" }) });
    assert.ok(own.status >= 400);
  } finally {
    await stack.sql.query("update public.settings set signups_per_hour = 1000000");
  }
});

test("text is capped per person and for the whole app", async () => {
  const v = await visitor();
  const authorization = `Bearer ${signJwt({ sub: v.user, role: "authenticated", aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 }, stack.jwtSecret)}`;
  const add = async (n: number) => {
    const r = await fetch(`${stack.url}/rest/v1/rpc/add_transcript`, { method: "POST", headers: { apikey: stack.anonKey, authorization, "content-type": "application/json" }, body: JSON.stringify({ p_title: "x", p_passages: Array.from({ length: n }, () => ({ body: "words" })) }) });
    return r.ok ? "ok" : ((await r.json()) as { message: string }).message;
  };
  try {
    await stack.sql.query("update public.settings set bytes_free = 9000");
    assert.deepEqual([await add(4), (await add(2)).slice(0, 18)], ["ok", "That is more text "]);
    await stack.sql.query("update public.settings set bytes_free = 1500000, bytes_whole_app = 9000");
    assert.match(await add(2), /^This demo is full/);
  } finally {
    await stack.sql.query("update public.settings set bytes_free = 1500000, bytes_whole_app = 150000000");
  }
});

test("stored search answers go after a day, and the old key can't be used for a free one", async () => {
  const v = await visitor();
  const ask = () => v.call(handleAi, { action: "search", key: "11111111-1111-4111-8111-111111111111", query: "leaving the job" });
  assert.equal((await ask()).status, 200);
  await sweep();
  assert.equal((await ask()).status, 200, "a retry on the same day gets its answer");
  await stack.sql.query("update public.credit_uses set finished_at = now() - interval '25 hours' where user_id = $1", [v.user]);
  await sweep();
  assert.equal((await row("select result from public.credit_uses where user_id = $1", [v.user])).result, null);
  assert.equal((await ask()).body.code, "key_reused");
});

test("one network address can't take all demo accounts of the hour, and is not stored", async () => {
  const from = (ip: string) => post(handleDemo, { action: "start" }, { "x-forwarded-for": `${ip}, 10.0.0.1` });
  const codes = (await Promise.all(Array.from({ length: 7 }, () => from("203.0.113.7")))).map((r) => r.status).sort();
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429]);
  assert.equal((await from("203.0.113.8")).status, 200);
  assert.ok(!JSON.stringify((await stack.sql.query("select * from public.demo_sources")).rows).includes("203.0"));
});

test("a made-up forwarded address doesn't get around the cap for one network address", async () => {
  const from = (made: string) => post(handleDemo, { action: "start" }, { "cf-connecting-ip": "203.0.113.50", "x-forwarded-for": `${made}, 203.0.113.50` });
  const codes = [];
  for (let i = 1; i <= 6; i++) codes.push((await from(`198.51.100.${i}`)).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
});

test("the history of a simulated plan never says that Stripe itself was involved", async () => {
  const v = await visitor();
  await v.pay("subscribe");
  const text = JSON.stringify(await row("select public.explain_account($1::text::uuid) e from (select set_config('request.jwt.claims', json_build_object('sub', $1::text)::text, true)) x", [v.user]));
  assert.match(text, /Told by Simulated Stripe/);
  assert.doesNotMatch(text.replaceAll("Simulated Stripe", ""), /Stripe/);
});

test("simulated steps are capped per day", async () => {
  const v = await visitor();
  await v.pay("subscribe");
  await stack.sql.query("update public.settings set simulated_steps_per_day = 3");
  try {
    assert.deepEqual([(await v.step("cancel_later")).status, (await v.step("cancel_undo")).status, (await v.step("cancel_later")).status], [200, 200, 429]);
  } finally {
    await stack.sql.query("update public.settings set simulated_steps_per_day = 80");
  }
});

test("a deleted transcript is gone from stored search answers too", async () => {
  const v = await visitor();
  const id = randomUUID();
  await stack.sql.query("insert into public.transcripts (id, user_id, title, passages, bytes) values ($1, $2, 'x', 1, 1)", [id, v.user]);
  await stack.sql.query("insert into public.passages (transcript_id, user_id, position, body) values ($1, $2, 1, 'a secret line')", [id, v.user]);
  await v.call(handleAi, { action: "index", transcript_id: id, batch: 0 });
  assert.match(JSON.stringify((await v.call(handleAi, { action: "search", key: randomUUID(), query: "secret" })).body), /a secret line/);
  await stack.sql.query("delete from public.transcripts where id = $1", [id]);
  assert.equal((await row("select count(*)::int n from public.credit_uses where user_id = $1 and result::text like '%secret%'", [v.user])).n, 0);
});

test("after a switch to a real key, simulated plans end and their accounts can still be deleted", async () => {
  const [a, b] = [await visitor(), await visitor()];
  await a.pay("subscribe");
  await b.pay("subscribe");
  const real = { ...deps, stripe: new FakeStripe("switch").client(), simulated: null };
  await stack.sql.query("update public.accounts set demo_until = now() - interval '1 minute' where user_id = $1", [b.user]);
  await stack.sql.query("update public.accounts set checked_at = now() where user_id <> all($1)", [[a.user, b.user]]);
  await post(handleSweep, {}, { "x-sweep-secret": SWEEP_SECRET }, real);
  assert.equal((await a.account()).plan, "free");
  assert.equal(await b.account(), undefined);
});

test("clearing old answers skips a row somebody else is changing instead of waiting for it", async () => {
  const v = await visitor();
  for (const query of ["leaving the job", "the river froze"]) assert.equal((await v.call(handleAi, { action: "search", key: randomUUID(), query })).status, 200);
  await stack.sql.query("update public.credit_uses set finished_at = now() - interval '2 days' where user_id = $1", [v.user]);
  const other = await stack.sql.connect();
  try {
    await other.query("begin");
    const { rows } = await other.query("select id from public.credit_uses where user_id = $1 order by id limit 1 for update", [v.user]);
    const tidy = stack.sql.query("select public.tidy_up()").then(() => "finished");
    const outcome = await Promise.race([tidy, new Promise((r) => setTimeout(r, 2000, "still waiting"))]);
    const left = await stack.sql.query("select id from public.credit_uses where user_id = $1 and result is not null", [v.user]);
    await other.query("rollback");
    await tidy;
    assert.equal(outcome, "finished");
    assert.deepEqual(left.rows, rows);
  } finally {
    other.release();
  }
});
