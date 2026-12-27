import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startStack, type Stack } from "../dev/stack.ts";
import { world } from "./world.ts";

let stack: Stack;
before(async () => void (stack = await startStack()));
after(() => stack.stop());

test("a message with a wrong signature is refused and changes nothing", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  assert.equal(await w.send(w.fake.outbox[0]!, "whsec_wrong"), 400);
  assert.equal((await w.account()).plan, "free");
});

test("first payment switches Pro on and brings the credits once, however often the message comes", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const events = w.fake.outbox.splice(0);
  for (const e of [...events, ...events.toReversed(), ...events]) assert.equal(await w.send(e), 200);
  assert.equal((await w.account()).plan, "pro");
  assert.deepEqual([await w.grants("pro"), (await w.grant("pro")).amount], [1, 500]);
});

test("an event that was handled is not handled again", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const [event] = w.fake.outbox.splice(0);
  await w.send(event!);
  const before = w.fake.requests;
  assert.equal(await w.send(event!), 200);
  assert.equal(w.fake.requests, before, "the repeat must not read Stripe");
});

test("an event that failed is handled when Stripe sends it again", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const [event] = w.fake.outbox.splice(0);
  w.fake.before = async () => { throw new Error("Stripe is not reachable"); };
  assert.equal(await w.send(event!), 500);
  w.fake.before = async () => {};
  assert.equal(await w.send(event!), 200);
  assert.equal((await w.account()).plan, "pro");
});

test("an old message after a cancel does not bring Pro back", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const old = w.fake.outbox.splice(0);
  w.fake.cancelNow(w.sub());
  await w.deliver();
  for (const e of old) await w.send(e);
  const a = await w.account();
  assert.deepEqual([a.plan, a.lock_reason], ["free", "ended"]);
});

test("a slow old reading of Stripe can't overwrite a newer one", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const [first] = w.fake.outbox.splice(0);
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let slowReads = 3; // the first message's three reads are answered before the cancel, but arrive after it
  w.fake.after = async (_p, method) => { if (method === "GET" && slowReads-- > 0) await held; };
  const slow = w.send(first!);
  while (slowReads > 0) await new Promise((r) => setTimeout(r, 5));
  w.fake.cancelNow(w.sub());
  await w.deliver();
  assert.equal((await w.account()).plan, "free");
  release();
  assert.equal(await slow, 200);
  assert.equal((await w.account()).plan, "free");
});

test("renewal adds one period of credits; a declined card locks; paying unlocks", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.fake.renew(w.sub(), true);
  await w.deliver();
  assert.equal(await w.grants("pro"), 2);
  w.fake.renew(w.sub(), false);
  await w.deliver();
  assert.deepEqual([(await w.account()).plan, (await w.account()).lock_reason, await w.grants("pro")], ["free", "payment_failed", 2]);
  assert.match((await w.explain()).now, /could not charge the card/);
  w.fake.recover(w.sub());
  await w.deliver();
  assert.deepEqual([(await w.account()).plan, (await w.account()).lock_reason, await w.grants("pro")], ["pro", null, 3]);
});

test("cancel at period end keeps Pro and can be taken back", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.fake.cancelAtEnd(w.sub(), true);
  await w.deliver();
  assert.equal((await w.account()).plan, "pro");
  assert.ok((await w.account()).cancels_at);
  w.fake.cancelAtEnd(w.sub(), false);
  await w.deliver();
  assert.equal((await w.account()).cancels_at, null);
});

test("full refund locks and takes unspent credits; partial refund changes nothing", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  const payment = w.payment();
  w.fake.refund(payment, 300);
  await w.deliver();
  assert.deepEqual([(await w.account()).plan, (await w.grant("pro")).revoked], ["pro", 0]);
  w.fake.refund(payment, 600);
  await w.deliver();
  assert.deepEqual([(await w.account()).lock_reason, (await w.grant("pro")).revoked], ["refunded", 500]);
  assert.equal((await w.ai({})).status, 200, "back on the free credits");
  assert.equal((await w.grant("pro")).spent, 0);
});

test("refund of a partly spent top-up: the refunded share goes, spent credits are written off and shown", async () => {
  const w = await world(stack);
  await w.pay("topup");
  await w.deliver();
  await stack.sql.query("update public.credit_grants set spent = 150 where user_id = $1 and kind = 'topup'", [w.user]);
  w.fake.refund(w.payment(), 250); // half of the price, so 100 of 200 credits; only 50 are left
  await w.deliver();
  assert.equal((await w.grant("topup")).revoked, 100);
  const e = await w.explain();
  assert.equal(e.written_off_credits, 50);
  assert.match(e.history[0]!.text, /100 credits were taken back after a refund \(50 of them were already used and written off\)/);
  await w.deliver();
  assert.equal((await w.grant("topup")).revoked, 100);
});

test("a lost message: the sweep finds it, repairs it and says so", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.loseMessages();
  assert.equal((await w.account()).plan, "free");
  assert.equal((await w.sweep()).body.repaired, 1);
  assert.equal((await w.account()).plan, "pro");
  assert.match((await w.explain()).history.at(-1)!.text, /message never arrived; the regular check against Stripe found and fixed it/);
});

test("the sweep needs its secret", async () => {
  const w = await world(stack);
  assert.equal((await w.sweep("")).status, 401);
  assert.equal((await w.sweep("guess")).status, 401);
});

test("two tabs get one customer and one checkout page", async () => {
  const w = await world(stack);
  // Stripe takes its time to create things, so both tabs have looked before either of them has created anything.
  w.fake.before = async (_path, method) => { if (method === "POST") await new Promise((r) => setTimeout(r, 200)); };
  const [a, b] = await Promise.all([w.billing("subscribe"), w.billing("subscribe")]);
  assert.equal(a.body.url, b.body.url);
  assert.equal(w.fake.customers.size, 1);
  assert.equal(w.fake.sessions.size, 1);
});

test("no second checkout while the first payment's message is still on its way", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  assert.equal((await w.billing("subscribe")).body.code, "already_subscribed");
});

test("a cancel that starts at Stripe ends Pro and keeps the paid credits", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  w.fake.cancelNow(w.sub());
  await w.deliver();
  assert.deepEqual([(await w.account()).lock_reason, (await w.grant("pro")).revoked], ["ended", 0]);
});

test("a customer deleted in Stripe ends Pro", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  w.fake.deleteCustomer((await w.account()).stripe_customer_id);
  await w.deliver();
  assert.equal((await w.account()).lock_reason, "ended");
});

test("a wrong or expired Stripe key locks nobody", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  w.fake.customers.clear(); // this key belongs to a Stripe account that has never seen our people
  await w.sweep();
  assert.equal((await w.account()).plan, "pro");
});

test("a refund is not forgotten when a hundred payments follow it", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.fake.refund(w.payment(), 900);
  await w.deliver();
  assert.equal((await w.account()).lock_reason, "refunded");
  for (let i = 0; i < 101; i++) w.fake.buyTopup((await w.account()).stripe_customer_id);
  await w.sweep();
  assert.deepEqual([(await w.account()).lock_reason, (await w.grant("pro")).revoked], ["refunded", 500]);
});

test("accounts that fail every check don't hold up the others", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.loseMessages();
  await stack.sql.query("update public.accounts set checked_at = now() where user_id <> $1", [w.user]);
  await stack.sql.query("delete from public.notices"); // those of earlier tests' people, whom this simulated Stripe doesn't know
  await stack.sql.query(`with u as (insert into auth.users (id, email, aud, role) select gen_random_uuid(), 'broken' || i || '@example.com', 'authenticated', 'authenticated' from generate_series(1, 25) i returning id)
    select count(*) from u`);
  await stack.sql.query("update public.accounts a set stripe_customer_id = 'cus_unknown_' || a.user_id, checked_at = null from auth.users u where u.id = a.user_id and u.email like 'broken%'");
  await stack.sql.query("update public.accounts set checked_at = now() - interval '1 second' where user_id = $1", [w.user]);
  assert.equal((await w.sweep()).body.failed, 25);
  assert.equal((await w.account()).plan, "free");
  await w.sweep();
  assert.equal((await w.account()).plan, "pro");
  await stack.sql.query("delete from auth.users where email like 'broken%'");
});

test("a checkout paid while a second tab asks for one does not lead to a second subscription", async () => {
  const w = await world(stack);
  const { body } = await w.billing("subscribe");
  let paid = false;
  w.fake.after = async (path, method) => {
    if (paid || method !== "GET" || path !== "subscriptions") return;
    paid = true;
    w.fake.payCheckout(body.url.split("/").at(-1));
  };
  const second = await w.billing("subscribe");
  w.fake.after = async () => {};
  assert.equal(second.body.url, body.url, "the second tab gets the page that is already paid");
});

test("a checkout page made while the account is being deleted is closed again", async () => {
  const w = await world(stack);
  await w.pay("topup");
  w.fake.after = async (path, method) => {
    if (method === "POST" && path === "checkout/sessions") await stack.sql.query("select public.start_deletion($1)", [w.user]);
  };
  assert.equal((await w.billing("topup")).body.code, "closing");
  w.fake.after = async () => {};
  assert.ok([...w.fake.sessions.values()].every((s) => s.status !== "open"));
});
