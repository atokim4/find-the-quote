import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startStack, type Stack } from "../dev/stack.ts";
import { stopAllPayments } from "../functions-src/lib/stripe.ts";
import { type World, world } from "./world.ts";

let stack: Stack;
before(async () => void (stack = await startStack()));
after(() => stack.stop());
const left = async (w: World) => (await w.one("select (select count(*) from public.accounts where user_id = $1)::int account, (select count(*) from auth.users where id = $1)::int login, (select step from public.deletions where user_id = $1) step"));

test("deleting cancels the subscription, then removes the data and the login", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  assert.equal((await w.remove()).body.state, "deleted");
  assert.equal(w.sub().status, "canceled");
  assert.deepEqual(await left(w), { account: 0, login: 0, step: "done" });
});

test("if Stripe is down nothing is deleted yet, the account is closed, and the sweep finishes it", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  w.fake.before = async () => { throw new Error("Stripe is not reachable"); };
  assert.equal((await w.remove()).body.state, "in_progress");
  assert.deepEqual(await left(w), { account: 1, login: 1, step: "cancel_subscription" });
  assert.equal((await w.ai({})).body.code, "closing");
  w.fake.before = async () => {};
  await w.sweep();
  assert.equal(w.sub().status, "canceled");
  assert.deepEqual(await left(w), { account: 0, login: 0, step: "done" });
});

test("a crash after the data is gone still removes the login later", async () => {
  const w = await world(stack);
  await stack.sql.query("select public.start_deletion($1)", [w.user]);
  await stack.sql.query("update public.deletions set step = 'delete_data' where user_id = $1", [w.user]);
  await stack.sql.query("select public.delete_account_data($1)", [w.user]);
  assert.deepEqual(await left(w), { account: 0, login: 1, step: "delete_login" });
  await w.sweep();
  assert.deepEqual(await left(w), { account: 0, login: 0, step: "done" });
});

test("data can't be deleted while the subscription may still be running", async () => {
  const w = await world(stack);
  await stack.sql.query("select public.start_deletion($1)", [w.user]);
  await assert.rejects(stack.sql.query("select public.delete_account_data($1)", [w.user]), /cancelled first/);
});

test("an open checkout page is closed, so nobody pays for a deleted account", async () => {
  const w = await world(stack);
  const { body } = await w.billing("subscribe");
  await w.remove();
  assert.equal(w.fake.payCheckout(body.url.split("/").at(-1)), false);
});

test("a payment that slips in after the deletion is cancelled when its message arrives", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  w.fake.subs.forEach((s) => (s.status = "incomplete_expired")); // not live yet when the account goes
  await w.remove();
  w.sub().status = "active";
  await w.deliver();
  assert.equal(w.sub().status, "canceled");
});

test("with a wrong Stripe key an account is not deleted while its subscription keeps running", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  w.fake.customers.clear();
  assert.equal((await w.remove()).body.state, "in_progress");
  assert.equal((await left(w)).step, "cancel_subscription");
});

test("two cancellations at the same moment don't get in each other's way", async () => {
  const w = await world(stack);
  await w.pay("subscribe");
  await w.deliver();
  await w.billing("topup"); // an open checkout page as well
  const customer = (await w.account()).stripe_customer_id;
  w.fake.before = async (_path, method) => { if (method !== "GET") await new Promise((r) => setTimeout(r, 100)); };
  const both = () => Promise.all([stopAllPayments(w.deps.stripe, customer), stopAllPayments(w.deps.stripe, customer)]);
  await assert.doesNotReject(both());
  assert.equal(w.sub().status, "canceled");
});
