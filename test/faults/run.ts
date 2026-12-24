// Seeded fault runs on a real Postgres. Each seed is one person living through a random billing history while
// messages from Stripe get lost, doubled, delayed and mixed up, processes die at random points, and 30 AI calls run at once.
// The same history is played against our version and against the simple version (simple.ts).
// Stripe is simulated here (fake-stripe.ts). Usage: node test/faults/run.ts [seeds] [first seed] [report file]
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { signJwt, type Stack, startStack } from "../../dev/stack.ts";
import { handleAi } from "../../functions-src/ai.ts";
import { handleBilling } from "../../functions-src/billing.ts";
import { handleSweep } from "../../functions-src/sweep.ts";
import { handleWebhook } from "../../functions-src/webhook.ts";
import { FakeStripe, type Sent, signed } from "../fake-stripe.ts";
import { crashable, Dropped, makeDeps, mortalDb, newPerson, type Rng, rng, SWEEP_SECRET, WEBHOOK_SECRET } from "../kit.ts";
import { SIMPLE_SQL, simpleSearch, simpleWebhook } from "./simple.ts";

const SEEDS = Number(process.argv[2] ?? 240);
const FIRST = Number(process.argv[3] ?? 1);
const REPORT = process.argv[4];
const LANES = 6;
type Mode = "ours" | "simple";

interface Tally {
  histories: number; outages: number; wrongPlanBeforeCheck: number; wrongPlan: number; wrongCredits: number; freeCalls: number; overcharged: number; doubleSubscriptions: number; creditsStuck: number; fetchedLater: number;
  asked: number; delivered: number; crashes: number; aiFailures: number; lost: number; doubled: number; delayed: number; messages: number;
}
const empty = (): Tally => ({ histories: 0, outages: 0, wrongPlanBeforeCheck: 0, wrongPlan: 0, wrongCredits: 0, freeCalls: 0, overcharged: 0, doubleSubscriptions: 0, creditsStuck: 0, fetchedLater: 0, asked: 0, delivered: 0, crashes: 0, aiFailures: 0, lost: 0, doubled: 0, delayed: 0, messages: 0 });

/** What a careful person reading Stripe's books would say. Written separately from the app's own rule. */
function truth(stripe: FakeStripe, customer: string | null) {
  const own = <T extends { customer: string }>(m: Map<string, any>) => [...m.values()].filter((x: T) => x.customer === customer);
  const live = own(stripe.subs).filter((s) => s.status === "active");
  const newest = live.at(-1);
  const bills = own(stripe.invoices).filter((i) => i.status === "paid");
  const chargeOf = (i: any) => stripe.intents.get(i.payments.data[0].payment.payment_intent)!.latest_charge;
  const last = bills.filter((i) => i.parent.subscription_details.subscription === newest?.id).at(-1);
  const pro = !!newest && !!last && chargeOf(last).amount_refunded < 900;
  let credits = bills.filter((i) => chargeOf(i).amount_refunded < 900).length * 500;
  for (const p of own(stripe.intents).filter((p) => p.metadata.kind === "topup")) credits += 200 - Math.ceil((200 * p.latest_charge.amount_refunded) / 500);
  return { plan: pro ? "pro" : "free", credits, live: own(stripe.subs).filter((s) => ["active", "past_due"].includes(s.status)).length };
}

async function live(mode: Mode, seed: number, stack: Stack, fake: FakeStripe, t: Tally) {
  const r = rng(seed * 7919); // what the person does
  const net = rng(seed * 104729); // what the network and the servers do
  const base = makeDeps(stack, fake.client());
  const user = await newPerson(stack, `s${seed}-${mode}@example.com`);
  if (mode === "simple") await stack.sql.query("insert into simple.accounts (user_id) values ($1)", [user]);
  const token = signJwt({ sub: user, role: "authenticated", aud: "authenticated", email: `s${seed}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }, stack.jwtSecret);
  // Checking the login is Supabase Auth's job and has its own tests (access.test.ts); here it would only add waiting.
  const deps = { ...base, db: new Proxy(base.db, { get: (o, k) => (k === "auth" ? { getUser: async () => ({ data: { user: { id: user, email: `s${seed}@example.com` } }, error: null }) } : typeof Reflect.get(o, k, o) === "function" ? Reflect.get(o, k, o).bind(o) : Reflect.get(o, k, o)) }) };
  const call = (handler: (q: Request, d: typeof deps) => Promise<Response>, body: object, d = deps) =>
    handler(new Request("http://local/", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), d);
  let customer: string | null = null;
  // In some histories the webhook address stops answering for good halfway: every later message is lost.
  const outageFrom = net.chance(0.15) ? net.int(6) : Infinity;
  let step = -1;
  const pending: { event: Sent; tries: number }[] = [];
  const delivered = new Map<string, number>();

  const deathPoint = (q: Rng, p: number) => { const dies = q.chance(p); const at = q.int(4); let n = 0; return () => dies && n++ === at; };
  const timePasses = () => mode === "ours" && Promise.all([
    // Takes the account's lock first, as every function of the app does. Without it this statement itself caused deadlocks.
    stack.sql.query("update public.credit_uses c set held_until = clock_timestamp() - interval '1 second' from (select user_id from public.accounts where user_id = $1 for update) a where c.user_id = a.user_id and c.status = 'reserved'", [user]),
    stack.sql.query("update public.stripe_events set working_until = clock_timestamp() - interval '1 second' where customer_id = $1 and status = 'working'", [customer]),
  ]);

  // ---- messages from Stripe ----
  const collect = () => {
    const own = fake.outbox.filter((e) => e.data.object.customer === customer);
    fake.outbox = fake.outbox.filter((e) => e.data.object.customer !== customer);
    for (const event of own) {
      t.messages++;
      if (step >= outageFrom || net.chance(0.1)) { t.lost++; continue; }
      pending.push({ event, tries: 0 });
      if (net.chance(0.25)) { t.doubled++; pending.push({ event, tries: 0 }); }
    }
  };
  const deliver = async (all: boolean) => {
    collect();
    if (step >= outageFrom) { t.lost += pending.length; pending.length = 0; }
    for (let i = pending.length - 1; i > 0; i--) if (net.chance(0.5)) { const j = net.int(i + 1); [pending[i], pending[j]] = [pending[j]!, pending[i]!]; }
    const now = all ? pending.splice(0) : pending.splice(0, net.int(pending.length + 1));
    t.delayed += pending.length;
    const plans = now.map((m) => ({ m, q: rng(net.int(2 ** 31)) }));
    await Promise.all(plans.map(async ({ m, q }) => {
      const { payload, signature } = signed(m.event, WEBHOOK_SECRET);
      const dead = deathPoint(q, 0.12);
      await sleep(q.int(6));
      const status = await crashable(async (die) => {
        if (mode === "simple") return simpleWebhook(stack.sql, base.stripe, payload, signature, async () => { if (dead()) await die(); });
        return (await handleWebhook(new Request("http://local/", { method: "POST", headers: { "stripe-signature": signature }, body: payload }), { ...deps, db: mortalDb(deps.db, die, dead) })).status;
      }).catch((e) => { if (!(e instanceof Dropped)) throw e; t.crashes++; return 0; });
      if (status !== 200 && ++m.tries < 6) pending.push(m); // Stripe tries again
    }));
  };

  // ---- the person ----
  const checkout = async (kind: "subscribe" | "topup", payBoth: boolean) => {
    const tab = async () => {
      if (mode === "ours") {
        for (let i = 0; i < 5; i++) { const res = await call(handleBilling, { action: kind }); if (res.status !== 500) return res.ok ? ((await res.json()) as { url: string }).url.split("/").at(-1)! : null; }
        return null;
      }
      const c = customer ?? (await stack.sql.query("select customer from simple.accounts where user_id = $1", [user])).rows[0].customer ?? (await base.stripe.customers.create({ metadata: { user_id: user } })).id;
      await stack.sql.query("update simple.accounts set customer = $2 where user_id = $1", [user, c]);
      const s = await base.stripe.checkout.sessions.create({ mode: kind === "topup" ? "payment" : "subscription", customer: c, success_url: "http://x.invalid", line_items: [{ price: "p", quantity: 1 }], ...(kind === "topup" ? { payment_intent_data: { metadata: { kind: "topup", credits: "200" } } } : {}) });
      return s.id;
    };
    if (mode === "simple" && !customer) await tab(); // one customer, so that its messages find their way
    if (!customer && mode === "simple") customer = (await stack.sql.query("select customer from simple.accounts where user_id = $1", [user])).rows[0].customer;
    const [one, two] = await Promise.all([tab(), tab()]);
    if (!customer) customer = (await stack.sql.query("select stripe_customer_id c from public.accounts where user_id = $1", [user])).rows[0].c;
    if (one) fake.payCheckout(one);
    if (two && payBoth) fake.payCheckout(two);
  };
  const burst = async (n: number) => {
    const keys = Array.from({ length: n }, () => randomUUID());
    const calls = keys.flatMap((k) => (net.chance(0.15) ? [k, k] : [k])).map((key) => ({ key, q: rng(net.int(2 ** 31)) }));
    t.asked += n;
    const expire = net.chance(0.3) ? sleep(4).then(async () => void (await timePasses())) : undefined; // some calls outlive their hold
    await Promise.all(calls.map(async ({ key, q }) => {
      for (let i = 0; i < 40; i++) {
        const dead = deathPoint(q, 0.1);
        const slow = q.int(8), fails = q.chance(0.07);
        const embed = async (text = "x") => { await sleep(slow); if (fails) { t.aiFailures++; throw new Error("model error"); } return base.embed(text); };
        const status = await crashable(async (die) => {
          if (mode === "simple") return simpleSearch(stack.sql, user, embed, async () => { if (dead()) await die(); });
          return (await call(handleAi, { action: "search", key, query: `what did she say ${key.slice(0, 4)}` }, { ...deps, embed, db: mortalDb(deps.db, die, dead) })).status;
        }).catch((e) => { if (!(e instanceof Dropped)) throw e; t.crashes++; return 0; });
        if (status === 200) { delivered.set(key, (delivered.get(key) ?? 0) + 1); return; }
        if (status === 402 || status === 429) return;
        await sleep(3 + q.int(10));
        if (status === 0) await timePasses();
      }
    }));
    await expire;
  };

  const sub = () => [...fake.subs.values()].reverse().find((s) => s.customer === customer && s.status !== "canceled");
  const intents = (kind: string | null) => [...fake.intents.values()].filter((p) => p.customer === customer && p.status === "succeeded" && (p.metadata.kind ?? null) === kind);
  await burst(30);
  await checkout("subscribe", r.chance(0.3));
  const steps = 6 + r.int(6);
  for (let i = 0; i < steps; i++) {
    step = i;
    const s = sub(), what = r.int(11);
    if (!s) await checkout("subscribe", r.chance(0.3));
    else if (what === 0 || what === 1) s.status === "active" ? fake.renew(s, true) : fake.recover(s);
    else if (what === 2) s.status === "active" && fake.renew(s, false);
    else if (what === 3) fake.recover(s);
    else if (what === 4) fake.cancelAtEnd(s, !s.cancel_at_period_end);
    else if (what === 5) fake.cancelNow(s);
    else if (what === 6) { const p = intents(null).at(-1); if (p) fake.refund(p, r.chance(0.5) ? 900 : 300); }
    else if (what === 7) await checkout("topup", false);
    else if (what === 8) { const p = intents("topup").at(-1); if (p) fake.refund(p, r.chance(0.5) ? 500 : 170); }
    else await burst(30);
    if (net.chance(0.6)) await deliver(false);
  }
  await burst(30);
  for (let i = 0; i < 8 && (i === 0 || pending.length); i++) { await timePasses(); await deliver(true); }

  /** Asks once more for a result that was charged. It must come back, free of charge. */
  const askAgain = async (key: string) => (await call(handleAi, { action: "search", key, query: `what did she say ${key.slice(0, 4)}` })).status === 200;
  return { user, customer, delivered, outage: outageFrom < Infinity, askAgain, planNow: async () => (await stack.sql.query(mode === "ours" ? "select plan from public.accounts where user_id = $1" : "select plan from simple.accounts where user_id = $1", [user])).rows[0].plan as string };
}

async function play(mode: Mode, stack: Stack) {
  const t = empty();
  const fake = new FakeStripe(mode === "ours" ? "o" : "s");
  const slow = rng(FIRST);
  fake.before = async () => { if (slow.chance(0.02)) throw new Error("Stripe is not reachable"); };
  fake.after = async () => { await sleep(slow.int(7)); };
  if (mode === "simple") fake.before = async () => {}; // the simple version gets the calmer Stripe
  const people: Awaited<ReturnType<typeof live>>[] = [];
  const seeds = Array.from({ length: SEEDS }, (_, i) => FIRST + i);
  await Promise.all(Array.from({ length: LANES }, async () => { for (let s = seeds.shift(); s !== undefined; s = seeds.shift()) people.push(await live(mode, s, stack, fake, t)); }));

  const wrongPlans = async () => { let n = 0; for (const p of people) if ((await p.planNow()) !== truth(fake, p.customer).plan) n++; return n; };
  t.histories = people.length;
  t.outages = people.filter((p) => p.outage).length;
  t.wrongPlanBeforeCheck = await wrongPlans();
  if (mode === "ours") {
    await stack.sql.query("update public.credit_uses set held_until = clock_timestamp() - interval '1 second' where status = 'reserved'");
    const deps = makeDeps(stack, fake.client());
    const from = new Date();
    for (let i = 0; i < SEEDS; i++) { // the timer keeps firing until everybody was looked at once
      await handleSweep(new Request("http://local/", { method: "POST", headers: { "x-sweep-secret": SWEEP_SECRET } }), deps);
      const { rows } = await stack.sql.query("select count(*)::int n from public.accounts where stripe_customer_id is not null and (synced_at is null or synced_at < $1)", [from]);
      if (rows[0].n === 0) break;
    }
  }
  t.wrongPlan = await wrongPlans();
  for (const p of people) {
    const real = truth(fake, p.customer);
    t.doubleSubscriptions += Math.max(0, real.live - 1);
    t.delivered += p.delivered.size;
    if (mode === "ours") {
      const { rows: [g] } = await stack.sql.query("select coalesce(sum(amount - revoked) filter (where kind <> 'free'), 0)::int paid, sum(spent)::int spent, sum(held)::int held from public.credit_grants where user_id = $1", [p.user]);
      const { rows: uses } = await stack.sql.query("select request_key from public.credit_uses where user_id = $1 and status = 'settled'", [p.user]);
      const charged = new Set(uses.map((u) => u.request_key.slice(7)));
      if (g.paid !== real.credits) t.wrongCredits++;
      t.creditsStuck += g.held;
      t.freeCalls += [...p.delivered.keys()].filter((k) => !charged.has(k)).length + Math.max(0, charged.size - g.spent);
      for (const k of charged) if (!p.delivered.has(k)) (await p.askAgain(k)) ? t.fetchedLater++ : t.overcharged++;
      const { rows: [again] } = await stack.sql.query("select sum(spent)::int spent from public.credit_grants where user_id = $1", [p.user]);
      t.overcharged += Math.max(0, again.spent - charged.size);
    } else {
      const { rows: [a] } = await stack.sql.query("select credits, granted from simple.accounts where user_id = $1", [p.user]);
      if (a.granted - 20 !== real.credits) t.wrongCredits++;
      const charged = a.granted - a.credits;
      t.freeCalls += Math.max(0, p.delivered.size - charged);
      t.overcharged += Math.max(0, charged - p.delivered.size);
    }
  }
  return t;
}

const began = Date.now();
const stack = await startStack();
await stack.sql.query(SIMPLE_SQL);
await stack.sql.query("update public.settings set daily_calls_per_person = 1000000, daily_calls_whole_app = 1000000"); // the caps have their own tests
const error = console.error;
console.error = (...a) => { if (!/webhook|AI call failed|not reachable|sweep|connection to Stripe/i.test(String(a[0]))) error(...a); };
const ours = await play("ours", stack);
const simple = await play("simple", stack);
await stack.stop();
const out = { seeds: `${FIRST}-${FIRST + SEEDS - 1}`, seconds: Math.round((Date.now() - began) / 100) / 10, postgres: "16.2", ours, simple };
if (REPORT) writeFileSync(REPORT, `${JSON.stringify(out, null, 2)}\n`);
console.table(Object.fromEntries(Object.keys(ours).map((k) => [k, { ours: ours[k as keyof Tally], simple: simple[k as keyof Tally] }])));
console.log(`${out.seconds} s`);
if (ours.wrongPlan || ours.wrongCredits || ours.freeCalls || ours.overcharged || ours.doubleSubscriptions || ours.creditsStuck) process.exitCode = 1;
