// The bundled files in Deno against Stripe's sandbox. Needs DENO (path) and STRIPE_SECRET_KEY (test key).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { ok, startDeno } from "./start.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";
assert.match(key, /_test_/, "STRIPE_SECRET_KEY must be a test key");
const stripe = new Stripe(key);
const pro = await stripe.prices.create({ unit_amount: 900, currency: "usd", recurring: { interval: "month" }, product_data: { name: "Find the quote Pro" } });
const top = await stripe.prices.create({ unit_amount: 500, currency: "usd", product_data: { name: "200 extra credits" } });
const { stack, http, secret, sweepSecret, stop } = await startDeno({ STRIPE_SECRET_KEY: key, STRIPE_PRICE_PRO: pro.id, STRIPE_PRICE_TOPUP: top.id });
const { body: login } = await http("/auth/v1/signup", { email: "deno@example.com", password: "sample-pass-1" });
const me = { authorization: `Bearer ${login.access_token}` };
const id = login.user.id as string;

const { body: transcript } = await http("/rest/v1/rpc/add_transcript", { p_title: "Sample", p_passages: [{ body: "She left the job in spring." }] }, me);
assert.equal((await http("/functions/v1/ai", { action: "index", transcript_id: transcript, batch: 0 }, me)).body.indexed, 1);
assert.equal((await http("/functions/v1/ai", { action: "search", key: randomUUID(), query: "leaving a job" }, me)).body.hits.length, 1);
assert.equal((await http("/functions/v1/ai", { action: "search", key: randomUUID(), query: "leaving a job" })).status, 401);
ok("ai: sign-up, index, search, refusal without a login");

assert.match((await http("/functions/v1/billing", { action: "subscribe" }, me)).body.url, /^https:\/\/checkout\.stripe\.com\//);
const customer = (await stack.sql.query("select stripe_customer_id c from public.accounts where user_id = $1", [id])).rows[0].c as string;
const session = (await stripe.checkout.sessions.list({ customer, limit: 1 })).data[0]!;
const card = await stripe.paymentMethods.create({ type: "card", card: { token: "tok_visa" }, billing_details: { email: "deno@example.com", name: "Sample Person" } });
await stripe.rawRequest("POST", `/v1/payment_pages/${session.id}/confirm`, { payment_method: card.id, expected_amount: session.amount_total! });
ok("billing: real Checkout session, paid with a test card");

const payload = JSON.stringify({ id: `evt_deno_${Date.now()}`, object: "event", type: "invoice.paid", data: { object: { id: "in_x", customer } } });
const deliver = (signature: string) => fetch(`${stack.url}/functions/v1/stripe-webhook`, { method: "POST", headers: { "stripe-signature": signature }, body: payload }).then((r) => r.status);
assert.equal(await deliver("t=1,v1=00"), 400);
assert.equal(await deliver(Stripe.webhooks.generateTestHeaderString({ payload, secret })), 200);
assert.equal((await stack.sql.query("select plan from public.accounts where user_id = $1", [id])).rows[0].plan, "pro");
ok("stripe-webhook: wrong signature refused; signed message (made here) leads to Pro, read from Stripe");

assert.equal((await http("/functions/v1/sweep", {}, { "x-sweep-secret": "no" })).status, 401);
assert.equal((await http("/functions/v1/sweep", {}, { "x-sweep-secret": sweepSecret })).body.checked, 1);
ok("sweep");
assert.equal((await http("/functions/v1/account", { action: "delete", confirm: "delete my account" }, me)).body.state, "deleted");
assert.equal((await stripe.subscriptions.list({ customer, status: "all" })).data[0]!.status, "canceled");
ok("account: deleted, and the subscription is cancelled at Stripe");
assert.equal((await http("/functions/v1/demo", { action: "info" })).body.payments, "stripe_test");
assert.match((await http("/functions/v1/demo", { action: "start" })).body.email, /^demo-/);
assert.equal((await http("/functions/v1/simulated-stripe", { action: "look" })).status, 401);
ok("demo: throwaway account; simulated-stripe refuses strangers");
await stop();
process.exit(0);
