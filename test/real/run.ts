// The same functions against Stripe's own sandbox. Needs STRIPE_SECRET_KEY (test key) and STRIPE_CLI (path to the CLI).
// Money is test money. Checkout is paid through the API call `stripe trigger` uses, not by typing a card into the page.
// Renewals: temporary sandbox keys can't create test clocks, so a short trial is put on the running subscription; when it
// ends Stripe itself opens the next period's invoice, and we finish that invoice at once instead of waiting an hour.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import Stripe from "stripe";
import { signJwt, startStack } from "../../dev/stack.ts";
import { handleAccount } from "../../functions-src/account.ts";
import { handleAi } from "../../functions-src/ai.ts";
import { handleBilling } from "../../functions-src/billing.ts";
import type { Deps } from "../../functions-src/lib/types.ts";
import { handleSweep } from "../../functions-src/sweep.ts";
import { EVENTS, handleWebhook } from "../../functions-src/webhook.ts";
import { makeDeps, SWEEP_SECRET } from "../kit.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/_test_/.test(key)) throw new Error("STRIPE_SECRET_KEY must be a test key");
const CLI = process.env.STRIPE_CLI ?? "stripe";
const only = process.argv[3]?.split(",");
const began = Date.now();
const at = () => `${((Date.now() - began) / 1000).toFixed(1)}s`;
const short = (id: string) => id.replace(/^([a-z]+(?:_test)?_).*(.{4})$/, "$1…$2");
const stripe = new Stripe(key, { maxNetworkRetries: 1 });
let requests = 0;
const MOST = Number(process.env.MAX_REQUESTS ?? 1000); // the sandbox has a small allowance; stop hard before it is used up
stripe.on("request", () => { if (++requests > MOST) { console.error(`stopped at ${MOST} requests`); process.exit(3); } });

const checks: { scenario: string; what: string; ok: boolean; got: string; at: string }[] = [];
const events: { at: string; type: string; id: string; answer: number }[] = [];
const stack = await startStack();
const secret = spawnSync(CLI, ["listen", "--print-secret"], { encoding: "utf8" }).stdout.trim();
if (!secret.startsWith("whsec_")) throw new Error("stripe listen gave no signing secret");
const pro = await stripe.prices.create({ unit_amount: 900, currency: "usd", recurring: { interval: "month" }, product_data: { name: "Find the quote Pro" } });
const top = await stripe.prices.create({ unit_amount: 500, currency: "usd", product_data: { name: "200 extra credits" } });
const base = makeDeps(stack, stripe);
const deps: Deps = { ...base, env: { ...base.env, webhookSecret: secret, proPrice: pro.id, topupPrice: top.id } };
const texts: unknown[] = [];
const deaf = new Set<string>(); // customers whose messages we lose on purpose

stack.onFunctions(async (req, name) => {
  if (name !== "stripe-webhook") return new Response(null, { status: 404 });
  const body = await req.text();
  const e = JSON.parse(body) as Stripe.Event;
  const o = e.data.object as { id: string; customer?: string };
  if (deaf.has(o.customer ?? o.id)) {
    events.push({ at: at(), type: `${e.type} (lost on purpose)`, id: short(e.id), answer: 0 });
    return new Response(null, { status: 503 });
  }
  const res = await handleWebhook(new Request(req.url, { method: "POST", headers: req.headers, body }), deps);
  events.push({ at: at(), type: e.type, id: short(e.id), answer: res.status });
  return res;
});
const listen: ChildProcess = spawn(CLI, ["listen", "--events", [...EVENTS].join(","), "--forward-to", `${stack.url}/functions/v1/stripe-webhook`], { stdio: ["ignore", "pipe", "pipe"] });
let ready = false, said = "";
for (const s of [listen.stdout!, listen.stderr!]) s.on("data", (d: Buffer) => { said = (said + d).slice(-500); if (/Ready!/.test(String(d))) ready = true; });
process.once("exit", () => listen.kill("SIGKILL"));
for (let i = 0; i < 80 && !ready; i++) await sleep(250);
if (!ready) throw new Error(`stripe listen is not ready: ${said.replace(/whsec_\w+/g, "whsec_…")}`);

async function person(scenario: string) {
  const email = `${scenario.replace(/\W+/g, "-")}@example.com`;
  const { data, error } = await deps.db.auth.admin.createUser({ email, password: "sample-pass-1", email_confirm: true });
  if (error) throw error;
  const user = data.user.id;
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt({ sub: user, role: "authenticated", aud: "authenticated", email, iat: now, exp: now + 3600 }, stack.jwtSecret);
  const post = async (h: (q: Request, d: Deps) => Promise<Response>, body: object) => {
    const r = await h(new Request("http://local/", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), deps);
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const row = async (q: string) => (await stack.sql.query(q, [user])).rows[0];
  const p = {
    user, post,
    account: () => row("select * from public.accounts where user_id = $1"),
    grants: async () => (await stack.sql.query("select kind, amount, spent, revoked from public.credit_grants where user_id = $1 and kind <> 'free' order by id", [user])).rows,
    customer: async () => (await p.account()).stripe_customer_id as string,
    sub: async () => (await stripe.subscriptions.list({ customer: await p.customer(), status: "all", limit: 1 })).data[0]!,
    async pay(action: "subscribe" | "topup") {
      const r = await post(handleBilling, { action });
      if (r.status !== 200) throw new Error(`checkout refused: ${r.body.error}`);
      const s = (await stripe.checkout.sessions.list({ customer: await p.customer(), limit: 1 })).data[0]!;
      const card = await stripe.paymentMethods.create({ type: "card", card: { token: "tok_visa" }, billing_details: { email, name: "Sample Person" } });
      await stripe.rawRequest("POST", `/v1/payment_pages/${s.id}/confirm`, { payment_method: card.id, expected_amount: s.amount_total! });
    },
    /** Waits until the app (not Stripe) shows it. The app only hears about it through the forwarded messages. */
    async see(what: string, check: () => Promise<[boolean, unknown]>, seconds = 20) {
      let last: [boolean, unknown] = [false, "nothing"];
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) if ((last = await check())[0]) break;
      checks.push({ scenario, what, ok: last[0], got: JSON.stringify(last[1]), at: at() });
    },
    plan: (plan: string, lock: string | null = null) => async (): Promise<[boolean, unknown]> => { const a = await p.account(); return [a?.plan === plan && a.lock_reason === lock, [a?.plan, a?.lock_reason]]; },
  };
  return p;
}
const cycleInvoice = async (customer: string) => {
  for (let i = 0; i < 40; i++) {
    const found = (await stripe.invoices.list({ customer, limit: 3 })).data.find((x) => x.billing_reason === "subscription_cycle");
    if (found) return found;
    await sleep(6000);
  }
  throw new Error("Stripe opened no renewal invoice in time");
};
const startShortTrial = async (sub: string) => stripe.subscriptions.update(sub, { trial_end: Math.floor(Date.now() / 1000) + 20, proration_behavior: "none" });

const SCENARIOS: Record<string, () => Promise<void>> = {
  async "subscribe, cancel, refund"() {
    const p = await person("subscribe, cancel, refund");
    await p.pay("subscribe");
    await p.see("first payment: Pro, 500 credits once", async () => { const g = await p.grants(); return [(await p.account()).plan === "pro" && g.length === 1 && g[0].amount === 500, g]; });
    const again = await p.post(handleBilling, { action: "subscribe" });
    await p.see("a second subscription is refused", async () => [again.body.code === "already_subscribed", again.body.code]);
    const sub = await p.sub();
    await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
    await p.see("cancel at period end: still Pro, end date known", async () => { const a = await p.account(); return [a.plan === "pro" && !!a.cancels_at, [a.plan, !!a.cancels_at]]; });
    await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
    await p.see("cancellation taken back", async () => { const a = await p.account(); return [a.plan === "pro" && !a.cancels_at, [a.plan, !!a.cancels_at]]; });
    const payment = (await stripe.paymentIntents.list({ customer: await p.customer(), limit: 1 })).data[0]!;
    await stripe.refunds.create({ payment_intent: payment.id, amount: 300 });
    await p.see("partial refund: nothing changes", async () => { const g = await p.grants(); return [(await p.account()).plan === "pro" && g[0].revoked === 0 && events.some((e) => e.type === "charge.refunded"), g]; });
    await stripe.refunds.create({ payment_intent: payment.id });
    await p.see("full refund: locked, credits gone", async () => { const g = await p.grants(), a = await p.account(); return [a.lock_reason === "refunded" && g[0].revoked === 500, [a.lock_reason, g]]; });
    await stripe.subscriptions.cancel(sub.id); // started outside our app
    await p.see("cancel now, from outside the app", p.plan("free", "ended"));
  },
  async "renewal"() {
    const p = await person("renewal");
    await p.pay("subscribe");
    await p.see("first payment: Pro", p.plan("pro"));
    await startShortTrial((await p.sub()).id);
    const invoice = await cycleInvoice(await p.customer());
    await stripe.invoices.finalizeInvoice(invoice.id!);
    await stripe.invoices.pay(invoice.id!).catch((e) => { if (!/already paid/i.test(e.message)) throw e; });
    await p.see("renewal invoice paid: Pro, a second 500 credits", async () => { const g = await p.grants(); return [(await p.account()).plan === "pro" && g.length === 2, g]; });
  },
  async "failed card"() {
    const p = await person("failed card");
    await p.pay("subscribe");
    await p.see("first payment: Pro", p.plan("pro"));
    const sub = await p.sub(), customer = await p.customer();
    const declines = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer });
    await stripe.subscriptions.update(sub.id, { default_payment_method: declines.id });
    await startShortTrial(sub.id);
    const invoice = await cycleInvoice(customer);
    await stripe.invoices.finalizeInvoice(invoice.id!);
    const declined = await stripe.invoices.pay(invoice.id!).then(() => "paid?", (e) => e.code as string);
    await p.see(`renewal declined by Stripe (${declined}): locked, no new credits`, async () => { const a = await p.account(), g = await p.grants(); return [a.lock_reason === "payment_failed" && g.length === 1, [a.plan, a.lock_reason, g.length]]; });
    const works = await stripe.paymentMethods.attach("pm_card_visa", { customer });
    await stripe.subscriptions.update(sub.id, { default_payment_method: works.id });
    await stripe.invoices.pay(invoice.id!, { payment_method: works.id });
    await p.see("card replaced and charged: Pro again, credits added", async () => { const a = await p.account(), g = await p.grants(); return [a.plan === "pro" && g.length === 2, [a.plan, a.lock_reason, g.length]]; });
  },
  async "top-up"() {
    const p = await person("top-up");
    await p.pay("topup");
    await p.see("top-up: 200 credits, still Free", async () => { const g = await p.grants(); return [g.length === 1 && g[0].amount === 200 && (await p.account()).plan === "free", g]; });
    await p.post(handleAi, { action: "search", key: randomUUID(), query: "what did she say" });
    await stack.sql.query("update public.credit_grants set spent = 150 where user_id = $1 and kind = 'topup'", [p.user]);
    const payment = (await stripe.paymentIntents.list({ customer: await p.customer(), limit: 1 })).data[0]!;
    await stripe.refunds.create({ payment_intent: payment.id, amount: 250 });
    await p.see("half refunded after 150 were used: 100 taken back, 50 of them written off", async () => { const g = (await p.grants())[0]; return [g.revoked === 100 && g.revoked + g.spent - g.amount === 50, g]; });
  },
  async "lost message"() {
    const p = await person("lost message");
    await p.post(handleBilling, { action: "subscribe" });
    deaf.add(await p.customer());
    await p.pay("subscribe");
    await sleep(6000);
    await p.see("paid but locked: the message never came", p.plan("free"), 1);
    await handleSweep(new Request("http://local/", { method: "POST", headers: { "x-sweep-secret": SWEEP_SECRET } }), deps);
    await p.see("one sweep later: Pro", p.plan("pro"), 1);
    deaf.delete(await p.customer());
    await stripe.customers.del(await p.customer());
    await p.see("customer deleted in Stripe: Pro ends", p.plan("free", "ended"));
  },
  async "account deletion"() {
    const p = await person("account deletion");
    await p.pay("subscribe");
    await p.see("first payment: Pro", p.plan("pro"));
    const customer = await p.customer();
    const r = await p.post(handleAccount, { action: "delete", confirm: "delete my account" });
    const sub = (await stripe.subscriptions.list({ customer, status: "all", limit: 1 })).data[0]!;
    await p.see("account deleted: subscription cancelled at Stripe, data and login gone", async () => [r.body.state === "deleted" && sub.status === "canceled" && !(await p.account()), [r.body.state, sub.status]]);
  },
  /** Started 14 days ago as far as Stripe is concerned, with the free period ending in a minute: the notices go by calendar days. */
  async "dated notices"() {
    const p = await person("dated notices");
    const { data: made } = await deps.db.rpc("link_customer", { p_user: p.user, p_customer: (await stripe.customers.create({ payment_method: "pm_card_visa", invoice_settings: { default_payment_method: "pm_card_visa" } })).id });
    const price = await stripe.prices.create({ unit_amount: 900, currency: "gbp", recurring: { interval: "month" }, product_data: { name: "Find the quote Pro" } });
    const now = Math.floor(Date.now() / 1000), ends = now + 60;
    const sub = await stripe.subscriptions.create({ customer: made as string, items: [{ price: price.id }], backdate_start_date: now - 14 * 86_400, trial_end: now + 86_400, proration_behavior: "none" });
    await stripe.subscriptions.update(sub.id, { trial_end: ends, proration_behavior: "none" }); // in one step Stripe skips the first renewal of a backdated trial
    const letters = async () => (await stack.sql.query("select subject, body, sent_at from public.mailbox where user_id = $1 order by sent_at, subject", [p.user])).rows as { subject: string; body: string }[];
    const sweep = () => handleSweep(new Request("http://local/", { method: "POST", headers: { "x-sweep-secret": SWEEP_SECRET } }), deps);
    const has = (n: number, subject: RegExp) => async (): Promise<[boolean, unknown]> => { const l = await letters(); return [l.length === n && subject.test(l.at(-1)!.subject), l.map((x) => x.subject)]; };
    await p.see("free period running: Pro, reminder planned", async () => { const n = await stack.sql.query("select 1 from public.notices where user_id = $1 and kind = 'reminder' and status = 'planned'", [p.user]); return [(await p.account()).subscription_status === "trialing" && n.rows.length > 0, n.rows.length]; });
    await sweep();
    await p.see("reminder sent before the first payment", has(1, /^Reminder: £9 will be taken/), 2);
    await sleep(Math.max(0, ends * 1000 - Date.now()) + 10_000);
    let invoice: Stripe.Invoice | undefined;
    for (let i = 0; i < 9 && !invoice; i++) {
      invoice = (await stripe.invoices.list({ customer: made as string, limit: 3 })).data.find((x) => x.billing_reason === "subscription_cycle");
      if (!invoice) await sleep(15_000);
    }
    if (!invoice) throw new Error("Stripe opened no renewal invoice in time");
    await stripe.invoices.finalizeInvoice(invoice.id!);
    await stripe.invoices.pay(invoice.id!).catch((e) => { if (!/already paid/i.test(e.message)) throw e; });
    await p.see("first payment taken: Pro, active, credits", async () => { const a = await p.account(), g = await p.grants(); return [a.subscription_status === "active" && g.length === 1, [a.subscription_status, g.length]]; });
    await sweep();
    await p.see("cooling-off notice after the payment", has(2, /^You can cancel .* get money back/), 2);
    const cancel = await p.post(handleBilling, { action: "cancel" });
    await p.see("cancelled in the app: end notice at once, still Pro", async () => { const l = await letters(), a = await p.account(); return [cancel.status === 200 && l.length === 3 && l.some((x) => /subscription ends on/.test(x.subject)) && a.plan === "pro" && !!a.cancels_at, [l.map((x) => x.subject), a.plan]]; }, 3);
    const out = await p.post(handleBilling, { action: "cool_off" });
    const at_stripe = await stripe.subscriptions.retrieve(sub.id);
    const charge = (await stripe.paymentIntents.list({ customer: made as string, limit: 1, expand: ["data.latest_charge"] })).data[0]!.latest_charge as Stripe.Charge;
    await p.see("cooling-off cancellation: ended at Stripe, one day kept, the rest refunded, notice sent", async () => { const l = await letters(), a = await p.account(); return [out.status === 200 && at_stripe.status === "canceled" && charge.amount_refunded === out.body.refunded && out.body.refunded === 871 && l.length === 4 && l.some((x) => /subscription ended on/.test(x.subject)) && a.plan === "free", [out.body, at_stripe.status, charge.amount_refunded, l.map((x) => x.subject), a.plan]]; }, 3);
    await sleep(4000); // the rest of Stripe's messages
    await sweep();
    await p.see("another run of the timer sends nothing more", async () => { const l = await letters(); return [l.length === 4, l.length]; }, 1);
    texts.push(...(await letters()));
  },
  async "customer portal"() {
    const p = await person("customer portal");
    await p.pay("topup");
    const r = await p.post(handleBilling, { action: "portal" });
    await p.see("portal page opens", async () => [/^https:\/\/billing\.stripe\.com\//.test(r.body.url ?? ""), r.body.code ?? "link received"]);
  },
};

const chosen = Object.entries(SCENARIOS).filter(([n]) => !only || only.some((o) => n.includes(o)));
await Promise.all(chosen.map(([name, run]) => run().catch((e) => checks.push({ scenario: name, what: "stopped", ok: false, got: String(e.message).replace(/\w+_test_\w+/g, "[key]").slice(0, 200), at: at() }))));
await sleep(1500);
listen.kill("SIGINT");
const wrongAnswers = events.filter((e) => e.answer !== 200 && e.answer !== 0);
const report = { date: new Date().toISOString(), stripeApi: Stripe.API_VERSION, seconds: Math.round((Date.now() - began) / 1000), requests, checks, events, letters: texts };
if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(report, null, 2)}\n`);
for (const c of checks) console.log(`${c.ok ? "ok  " : "BAD "} ${c.at.padStart(7)}  ${c.scenario}: ${c.what}${c.ok ? "" : `  got ${c.got}`}`);
console.log(`${events.length} messages from Stripe, ${wrongAnswers.length} not answered 200 | ${requests} API requests | ${report.seconds} s`);
await stack.stop();
process.exit(checks.every((c) => c.ok) ? 0 : 1);
