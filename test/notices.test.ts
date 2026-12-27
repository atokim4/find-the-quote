// The notices as the app sends them: planned from Stripe's data, written once, sent once, dropped when no longer true.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startStack, type Stack } from "../dev/stack.ts";
import { sendDue } from "../functions-src/lib/outbox.ts";
import { wantedNotices } from "../functions-src/lib/notices.ts";
import { readStripe, type Seen } from "../functions-src/lib/stripe.ts";
import { syncAccount } from "../functions-src/lib/sync.ts";
import { FakeStripe } from "./fake-stripe.ts";
import { type World, world } from "./world.ts";

let stack: Stack;
before(async () => void (stack = await startStack()));
after(() => stack.stop());

const secs = (iso: string) => Date.parse(iso.length === 10 ? `${iso}T10:00:00Z` : iso) / 1000;
/** A person whose calendar we set. The subscription starts on the given day. */
async function person(start: string, plan: Partial<FakeStripe["plan"]> = {}, rulesFrom = "2027-01-01") {
  const w = await world(stack);
  // The timer looks at everybody; the people of earlier tests belong to another simulated Stripe.
  await stack.sql.query("update public.accounts set stripe_customer_id = null where user_id <> $1", [w.user]);
  await stack.sql.query("delete from public.leavings where user_id <> $1", [w.user]);
  let now = secs(start);
  w.fake.time = () => now;
  w.fake.plan = { unit: "month", count: 1, price: 900, trialDays: 0, ...plan };
  w.deps.now = () => now;
  w.deps.env.noticeRulesFrom = rulesFrom;
  await w.pay("subscribe");
  await w.deliver();
  const p = {
    ...w,
    at(iso: string) { now = secs(iso); },
    /** Requests to Stripe that match fail, until somebody clears it. */
    outage(hit: (path: string, method: string) => boolean) { w.fake.before = async (path, method) => { if (hit(path, method)) throw new Error("Stripe is not reachable"); }; },
    /** Time passes: Stripe renews by itself, its messages arrive, the timer runs. */
    async to(iso: string, sweep = true) {
      now = secs(iso);
      w.fake.advance();
      await w.deliver();
      if (sweep) assert.equal((await w.sweep()).body.failed, 0);
    },
    async mail() {
      const { rows } = await stack.sql.query("select subject, body, to_char(sent_at at time zone 'utc', 'YYYY-MM-DD') as day from public.mailbox where user_id = $1 order by sent_at, subject", [w.user]);
      return rows as { subject: string; body: string; day: string }[];
    },
    plan: async () => (await stack.sql.query("select kind || ' ' || about || ' ' || status s from public.notices where user_id = $1 order by send_at, kind", [w.user])).rows.map((r) => r.s as string),
    customer: async () => (await w.account()).stripe_customer_id as string,
  };
  return p;
}
const days = (m: { day: string; subject: string }[]) => m.map((x) => `${x.day} ${x.subject}`);

test("a monthly plan gets one reminder in six months, seven days ahead, with what Annex C lists", async () => {
  const p = await person("2027-06-01");
  for (const d of ["2027-06-24", "2027-07-01", "2027-08-01", "2027-09-01", "2027-10-01", "2027-11-01", "2027-11-23"]) await p.to(d);
  assert.deepEqual(await p.mail(), []);
  await p.to("2027-11-24T11:00:00Z");
  await p.to("2027-11-25");
  await p.to("2027-12-01T11:00:00Z");
  const mail = await p.mail();
  assert.deepEqual(days(mail), ["2027-11-24 Reminder: £9 will be taken for Find the quote Pro on 1 December 2027"]);
  for (const part of ["renews automatically. £9 will be taken on 1 December 2027 unless you cancel", "The previous payment was also £9", "at least £9 every month", "The next payment is on 1 January 2028", "least you will pay in total from then on is £9", "http://localhost:5173/#/billing/cancel", "before 1 December 2027 at 10:00"]) assert.ok(mail[0]!.body.includes(part), part);
  assert.ok((await p.plan()).includes("reminder 2028-06-01 planned"));
});

test("a trial: reminder before the first payment, cooling-off notice after it, nothing twice", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  await p.to("2027-02-08T11:00:00Z");
  await p.to("2027-02-15T09:00:00Z");
  assert.equal((await p.mail()).length, 1, "the cooling-off notice waits for the renewal");
  await p.to("2027-02-15T10:05:00Z");
  await p.to("2027-02-16");
  const mail = await p.mail();
  assert.deepEqual(days(mail), ["2027-02-08 Reminder: £9 will be taken for Find the quote Pro on 15 February 2027", "2027-02-15 You can cancel Find the quote Pro until 1 March 2027 and get money back"]);
  assert.match(mail[0]!.body, /first payment after your free period/);
  assert.match(mail[1]!.body, /began on 15 February 2027 and ends on 1 March 2027/);
});

test("a free period whose current period starts later than the trial, as Stripe reports it for a backdated subscription, is not a renewal", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  p.sub().items.data[0].current_period_start = secs("2027-02-15T09:50:00Z");
  await p.to("2027-02-15T09:51:00Z");
  assert.deepEqual((await p.mail()).map((m) => m.subject), ["Reminder: £9 will be taken for Find the quote Pro on 15 February 2027"]);
});

test("a yearly plan is reminded twice and gets a cooling-off notice", async () => {
  const p = await person("2027-03-05", { unit: "year", price: 9000 });
  for (const d of ["2028-02-04T11:00:00Z", "2028-02-27T11:00:00Z", "2028-03-05T10:05:00Z"]) await p.to(d);
  assert.deepEqual(days(await p.mail()).map((x) => x.slice(0, 19)), ["2028-02-04 Reminder", "2028-02-27 Reminder", "2028-03-05 You can "]);
});

test("a contract made before 2027 gets none of them", async () => {
  const p = await person("2026-12-31T23:30:00Z", { trialDays: 14 });
  await p.to("2027-01-14");
  await p.billing("cancel");
  assert.deepEqual([await p.plan(), await p.mail()], [[], []]);
  const q = await person("2027-01-01", { trialDays: 14 });
  assert.equal((await q.plan())[0], "reminder 2027-01-15 planned");
});

test("cancel in the account: no question, no email address, the notice comes at once, planned reminders go", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-18");
  assert.equal((await p.billing("cancel")).status, 200);
  assert.equal((await p.billing("cancel")).status, 200, "pressing twice is fine");
  const [end, ...more] = await p.mail();
  assert.deepEqual([end!.day, end!.subject, more], ["2027-03-18", "Your Find the quote Pro subscription ends on 1 April 2027", []]);
  assert.deepEqual((await p.plan()).filter((x) => !x.startsWith("end")), ["reminder 2027-09-01 dropped", "reminder 2028-03-01 dropped"]);
  assert.equal((await p.account()).plan, "pro", "paid for until the end of the period");
  await p.to("2027-04-01T10:05:00Z");
  assert.deepEqual([(await p.account()).plan, (await p.mail()).length], ["free", 1], "the natural end sends nothing new");
});

test("a cancellation taken back brings the reminder back; cancelling again sends a new end notice", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-10");
  await p.billing("cancel");
  await p.to("2027-03-11");
  await p.billing("keep");
  assert.ok((await p.plan()).includes("reminder 2027-09-01 planned"));
  await p.to("2027-03-12");
  await p.billing("cancel");
  assert.deepEqual((await p.mail()).map((m) => m.day), ["2027-03-10", "2027-03-12"]);
});

test("a cancellation made at Stripe whose message got lost: no false reminder, and the end notice goes out", async () => {
  const p = await person("2027-06-01");
  for (const d of ["2027-07-01", "2027-08-01", "2027-09-01", "2027-10-01", "2027-11-01"]) await p.to(d);
  await p.to("2027-11-24T09:00:00Z");
  p.fake.cancelAtEnd(p.sub(), true);
  p.loseMessages();
  await p.to("2027-11-24T11:00:00Z");
  assert.deepEqual((await p.mail()).map((m) => m.subject), ["Your Find the quote Pro subscription ends on 1 December 2027"]);
});

test("a due reminder is checked against Stripe also when the timer has no turn left for the account", async () => {
  const p = await person("2027-06-01");
  await stack.sql.query("update public.notices set send_at = to_timestamp($2) where user_id = $1", [p.user, secs("2027-06-05")]);
  await stack.sql.query("update public.accounts set checked_at = now() + interval '20 years' where user_id = $1", [p.user]);
  p.fake.cancelAtEnd(p.sub(), true);
  p.loseMessages();
  await p.to("2027-06-06");
  assert.deepEqual((await p.mail()).map((m) => m.subject), ["Your Find the quote Pro subscription ends on 1 July 2027"]);
});

test("an extended trial moves the planned reminder; one already sent is followed by the right one", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  const extend = (iso: string) => { const s = p.sub(); s.trial_end = s.billing_cycle_anchor = s.items.data[0].current_period_end = secs(iso); };
  extend("2027-02-20");
  await p.to("2027-02-08T11:00:00Z");
  assert.deepEqual([(await p.plan()).slice(0, 2), await p.mail()], [["reminder 2027-02-15 dropped", "reminder 2027-02-20 planned"], []]);
  await p.to("2027-02-13T11:00:00Z");
  extend("2027-02-28");
  await p.to("2027-02-21T11:00:00Z");
  assert.deepEqual(days(await p.mail()).map((x) => x.slice(-16)), [" 20 February 2027", " 28 February 2027"].map((x) => x.slice(-16)));
});

test("a plan switched from monthly to yearly gets the yearly reminders", async () => {
  const p = await person("2027-02-01");
  await p.to("2027-02-10");
  p.fake.plan = { unit: "year", count: 1, price: 9000, trialDays: 0 };
  Object.assign(p.sub().items.data[0], { current_period_start: secs("2027-02-10"), current_period_end: secs("2028-02-10"), price: { unit_amount: 9000, recurring: { interval: "year", interval_count: 1 } } });
  p.sub().billing_cycle_anchor = secs("2027-02-10");
  await p.to("2027-02-11");
  assert.deepEqual((await p.plan()).filter((x) => x.endsWith("planned")), ["early_reminder 2028-02-10 planned", "reminder 2028-02-10 planned", "early_reminder 2029-02-10 planned", "reminder 2029-02-10 planned"]);
});

test("a subscription that ends because no card worked gets no 'you cancelled' notice", async () => {
  const p = await person("2027-03-01");
  p.fake.cancelNow(p.sub());
  p.sub().cancellation_details = { reason: "payment_failed" };
  await p.to("2027-03-20");
  assert.deepEqual(await p.mail(), []);
});

test("first 14 days: everything back, over at once, credits gone, one refund however often it is pressed", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-04");
  assert.deepEqual((await p.billing("leaving")).body.cooling_off, { which: "initial", last: "2027-03-15", refund: 900, currency: "gbp" });
  const both = await Promise.all([p.billing("cool_off"), p.billing("cool_off")]);
  assert.ok(both.some((r) => r.status === 200 && r.body.refunded === 900));
  assert.deepEqual([p.fake.refundRequests, p.payment().latest_charge.amount_refunded, p.sub().status], [1, 900, "canceled"]);
  await p.to("2027-03-05");
  assert.deepEqual([(await p.account()).plan, (await p.mail()).map((m) => m.subject)], ["free", ["Your Find the quote Pro subscription ended on 4 March 2027"]]);
  assert.ok((await p.grant("pro")).expires_at <= new Date(secs("2027-03-04") * 1000));
});

test("after a trial: a share for the used days stays, the rest goes back; without the notice everything goes back", async () => {
  const leave = async (sweep: boolean) => {
    const p = await person("2027-02-01", { trialDays: 14, price: 2800 });
    await p.to("2027-02-15T10:05:00Z", sweep);
    await p.to("2027-02-18", false);
    const { cooling_off } = (await p.billing("leaving")).body;
    assert.deepEqual((await p.billing("cool_off")).body, { refunded: cooling_off.refund, currency: "gbp" });
    assert.equal(p.payment().latest_charge.amount_refunded, cooling_off.refund);
    return cooling_off;
  };
  assert.deepEqual(await leave(true), { which: "renewal", last: "2027-03-01", refund: 2400, currency: "gbp" });
  assert.equal((await leave(false)).refund, 2800);
});

test("the cooling-off period closes after its last day, and the normal way out stays open", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-15T23:00:00Z");
  assert.equal((await p.billing("leaving")).body.cooling_off.last, "2027-03-15");
  await p.to("2027-03-16T09:00:00Z");
  const no = await p.billing("cool_off");
  assert.deepEqual([no.status, no.body.code, p.fake.refundRequests, p.sub().status], [409, "no_cooling_off", 0, "active"]);
  assert.equal((await p.billing("cancel")).status, 200);
});

test("a cooling-off notice that goes out late says so and gives the full 14 days", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  await p.to("2027-02-15T10:05:00Z", false);
  await p.to("2027-02-25");
  const m = (await p.mail()).at(-1)!;
  assert.match(m.body, /ends on 11 March 2027.*period has been extended/s);
  await p.to("2027-03-10");
  assert.equal((await p.billing("leaving")).body.cooling_off.last, "2027-03-11");
});

test("the refund is finished by the timer when Stripe fails halfway", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-04");
  p.fake.before = async (path, method) => { if (method === "POST" && path === "refunds") throw new Error("Stripe is not reachable"); };
  assert.equal((await p.billing("cool_off")).status, 500);
  assert.deepEqual([p.sub().status, p.payment().latest_charge.amount_refunded], ["canceled", 0]);
  p.fake.before = async () => {};
  assert.equal((await p.sweep()).body.refunds_finished, 1);
  assert.equal((await p.sweep()).body.refunds_finished, 0);
  assert.deepEqual([p.fake.refundRequests, p.payment().latest_charge.amount_refunded], [1, 900]);
});

test("deleting the account sends the end notice before the data goes", async () => {
  const p = await person("2027-03-01");
  const sent: string[] = [];
  p.deps.mail = { send: async (m) => { sent.push(m.subject); return m.at; } };
  assert.equal((await p.remove()).body.state, "deleted");
  assert.deepEqual(sent, ["Your Find the quote Pro subscription ended on 1 March 2027"]);
});

test("a timer overtaken by a newer reading looks again instead of sending from the old plan", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  await p.to("2027-02-08T09:00:00Z");
  const { db } = p.deps;
  let once = true;
  const overtaken = new Proxy(db, { get(o, k) {
    if (k !== "rpc") { const v = Reflect.get(o, k, o); return typeof v === "function" ? v.bind(o) : v; }
    return async (name: string, args: object) => {
      if (name === "plan_notices" && once) {
        once = false; // the person cancels; another timer reads that, and dies before it has planned the notices
        p.fake.cancelAtEnd(p.sub(), true);
        p.loseMessages();
        const { data: ticket } = await db.rpc("take_ticket");
        const seen = await readStripe(p.deps.stripe, await p.customer());
        await db.rpc("apply_billing", { p_user: p.user, p_ticket: ticket, p_seen: seen, p_cause: "sweep", p_event: null });
      }
      return db.rpc(name, args);
    };
  } });
  p.deps.db = overtaken;
  await p.to("2027-02-08T11:00:00Z", false);
  await syncAccount(p.deps, p.user, await p.customer(), "sweep");
  await sendDue(p.deps, p.user);
  assert.deepEqual((await p.mail()).map((m) => m.subject), ["Your Find the quote Pro subscription ends on 15 February 2027"]);
});

test("a reading of Stripe that is older than the one applied plans nothing", async () => {
  const p = await person("2027-03-01");
  const { data } = await p.deps.db.rpc("plan_notices", { p_user: p.user, p_ticket: 1, p_wanted: [], p_until: {}, p_now: secs("2027-03-02") });
  assert.deepEqual([data, await p.plan()], ["stale", ["reminder 2027-09-01 planned", "reminder 2028-03-01 planned"]]);
});

async function dueReminder(): Promise<World & { customer: () => Promise<string>; mail: () => Promise<unknown[]>; to: (d: string, s?: boolean) => Promise<void> }> {
  const p = await person("2027-02-01", { trialDays: 14 });
  await p.to("2027-02-08T11:00:00Z", false);
  await syncAccount(p.deps, p.user, await p.customer(), "sweep");
  return p;
}
test("two timers at once send a notice once", async () => {
  const p = await dueReminder();
  let handed = 0;
  const mail = p.deps.mail;
  p.deps.mail = { send: async (m) => { handed++; return mail.send(m); } };
  await Promise.all(Array.from({ length: 8 }, () => sendDue(p.deps, p.user)));
  assert.deepEqual([handed, (await p.mail()).length], [1, 1]);
});
test("a timer that dies after handing the notice over: the next one hands it over under the same id and it stays one", async () => {
  const p = await dueReminder();
  const mail = p.deps.mail, ids: string[] = [];
  p.deps.mail = { send: async (m) => { ids.push(m.id); const at = await mail.send(m); if (ids.length === 1) throw new Error("the process died"); return at; } };
  await assert.rejects(sendDue(p.deps, p.user));
  assert.equal(await sendDue(p.deps, p.user), 0, "still claimed");
  assert.equal(await sendDue(p.deps, p.user, p.deps.now() + 130), 1);
  assert.deepEqual([ids.length, new Set(ids).size, (await p.mail()).length], [2, 1, 1]);
});

// ---- faults found by a separate attack on this code; each test failed before its fix ----
const isRefund = (path: string, method: string) => method === "POST" && path === "refunds";
const never = () => false;
const mailDown = async (): Promise<number> => { throw new Error("the mail service is down"); };

test("deleting the account while a cooling-off refund is unfinished: the money still goes back", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-04");
  p.outage(isRefund);
  assert.equal((await p.billing("cool_off")).status, 500);
  await p.remove();
  assert.ok(await p.account(), "nothing is deleted while the refund is owed");
  p.outage(never);
  await p.sweep();
  assert.deepEqual([p.payment().latest_charge.amount_refunded, p.fake.refundRequests, await p.account()], [900, 1, undefined]);
});

test("a part refunded by hand while the cooling-off refund waits: the rest goes back, no more", async () => {
  const p = await person("2027-03-01");
  await p.to("2027-03-04");
  p.outage(isRefund);
  assert.equal((await p.billing("cool_off")).status, 500);
  p.outage(never);
  p.fake.refund(p.payment(), 450);
  assert.deepEqual([(await p.sweep()).body.failed, p.payment().latest_charge.amount_refunded], [0, 900]);
});

test("a trial shorter than 14 days: cancelled inside the first 14 days, everything goes back", async () => {
  const p = await person("2027-02-01", { trialDays: 7, price: 2800 });
  await p.to("2027-02-08T10:05:00Z");
  await p.to("2027-02-10");
  assert.equal((await p.billing("cool_off")).body.refunded, 2800);
});

test("a payment taken while the cooling-off cancellation could not reach Stripe goes back too", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  await p.to("2027-02-15T09:55:00Z");
  p.outage((_path, method) => method === "DELETE");
  assert.equal((await p.billing("cool_off")).status, 500);
  await p.to("2027-02-15T10:01:00Z", false); // the trial ends and Stripe charges
  p.outage(never);
  assert.equal((await p.sweep()).body.refunds_finished, 1);
  assert.deepEqual([p.payment().amount_received, p.sub().status, p.payment().latest_charge.amount_refunded], [900, "canceled", 900]);
});

test("a cooling-off notice that only gets through ten days late carries that day and gives 14 days from it", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  const mail = p.deps.mail;
  p.deps.mail = { send: mailDown };
  await p.to("2027-02-15T10:05:00Z", false);
  await p.sweep();
  p.deps.mail = mail;
  await p.to("2027-02-25");
  const m = (await p.mail()).at(-1)!;
  await p.to("2027-03-05");
  assert.deepEqual([m.day, m.subject, (await p.billing("leaving")).body.cooling_off?.last], ["2027-02-25", "You can cancel Find the quote Pro until 11 March 2027 and get money back", "2027-03-11"]);
});

test("cancelling after a declined card ends it at once and stops further tries; the notice promises no Pro", async () => {
  const p = await person("2027-03-01");
  p.at("2027-04-01T10:01:00Z");
  p.fake.renew(p.sub(), false);
  await p.deliver();
  assert.equal((await p.billing("cancel")).status, 200);
  const m = (await p.mail()).at(-1)!;
  p.fake.recover(p.sub()); // Stripe's next automatic try
  assert.deepEqual([p.sub().status, p.payment().amount_received, m.subject], ["canceled", 0, "Your Find the quote Pro subscription ended on 1 April 2027"]);
  assert.doesNotMatch(m.body, /you can use Pro/);
});

test("cancelled on Stripe's own page after a declined card: the notice says that payment is still open", async () => {
  const p = await person("2027-03-01");
  p.at("2027-04-01T10:01:00Z");
  p.fake.renew(p.sub(), false);
  p.fake.cancelAtEnd(p.sub(), true);
  await p.deliver();
  await p.sweep();
  const m = (await p.mail()).at(-1)!;
  assert.match(m.body, /last payment was declined.*still open and may be tried again/s);
  assert.doesNotMatch(m.body, /you can use Pro|No further subscription payment/);
});

test("the first payment after a trial is declined: the notice does not promise to refund it", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  p.at("2027-02-15T10:05:00Z");
  p.fake.renew(p.sub(), false);
  await p.deliver();
  await p.sweep();
  const m = (await p.mail()).at(-1)!;
  assert.match(m.body, /payment of £9 has not gone through, so there is nothing to refund yet/);
  assert.doesNotMatch(m.body, /We refund the payment/);
});

test("the price changes while a reminder is stuck, and again after it went out: the last word is the right price", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  const mail = p.deps.mail;
  const price = (n: number) => { p.sub().items.data[0].price.unit_amount = p.fake.plan.price = n; };
  p.deps.mail = { send: mailDown };
  await p.to("2027-02-08T10:05:00Z", false);
  await p.sweep();
  p.deps.mail = mail;
  price(1200);
  await p.to("2027-02-09");
  price(1500);
  await p.to("2027-02-10");
  await p.to("2027-02-11");
  const all = await p.mail();
  assert.deepEqual(days(all), ["2027-02-09 Reminder: £12 will be taken for Find the quote Pro on 15 February 2027", "2027-02-10 Reminder: £15 will be taken for Find the quote Pro on 15 February 2027"]);
  assert.match(all[1]!.body, /replaces our earlier reminder, which said £12/);
});

test("the days before a payment that the key terms name are true for every month", async () => {
  await assert.rejects(stack.sql.query("update public.settings set reminder_days = 15"), /reminder_days/);
});

test("what the cooling-off notice promised holds after the setting is changed", async () => {
  await stack.sql.query("update public.settings set cooling_off_refund = 'nothing'");
  const p = await person("2027-02-01", { trialDays: 14, price: 2800 });
  await p.to("2027-02-15T10:05:00Z");
  await stack.sql.query("update public.settings set cooling_off_refund = 'used_days'");
  assert.match((await p.mail()).at(-1)!.body, /We refund the whole £28/);
  await p.to("2027-02-18");
  assert.equal((await p.billing("leaving")).body.cooling_off.refund, 2800);
});

test("a missed reminder is counted in the timer's report; one that a lost cancellation made needless is not", async () => {
  const p = await person("2027-02-01", { trialDays: 14 });
  const before = (await p.sweep()).body.notices_missed; // of the people in earlier tests
  await p.to("2027-02-15T10:05:00Z", false);
  assert.equal((await p.sweep()).body.notices_missed, before + 1);
  const q = await person("2027-02-01", { trialDays: 14 });
  await q.sweep();
  q.fake.cancelAtEnd(q.sub(), true);
  q.loseMessages();
  await q.to("2027-02-16", false);
  assert.equal((await q.sweep()).body.notices_missed, before + 1, "still only the first one");
  assert.ok((await q.plan()).includes("reminder 2027-02-15 dropped"));
});

// ---- the same attack, on the planning alone ----
type Sub = Seen["subs"][number];
const S = (iso: string) => Date.parse(iso) / 1000, DAY = 86_400;
const SET = { reminder_days: 7, early_reminder_days: 30, cooling_off_refund: "used_days" as const };
const sub = (o: Partial<Sub>): Sub => ({ id: "s", status: "active", created: 0, period_end: null, cancels_at: null, start: 0, period_start: null, anchor: 0, trial_start: null, trial_end: null, asked: null, ended_at: null, why: null, price: 900, currency: "gbp", unit: "month", count: 1, ...o });
const invoice = (at: number, end: number, reason: string): Seen["invoices"][number] => ({ id: `i${at}`, sub: "s", created: at, period_end: end, paid: 900, refunded: 0, disputed: false, starts: at, reason, intent: "p" });
const plan = (s: Sub, invoices: Seen["invoices"], now: number) => wantedNotices({ subs: [s], invoices, topups: [] }, now, "2027-01-01", SET);

test("a weekly plan keeps its reminders after Stripe's list of 100 invoices is full", () => {
  const start = S("2027-01-04T10:00:00Z"), W = 7 * DAY;
  const reminded = (listed: number) => {
    const out = new Set<number>();
    for (let d = 0; d < 365 * 4; d += 2) { // a reminder is due for three days
      const now = start + d * DAY + 3600, n = Math.floor(d / 7);
      const invoices = Array.from({ length: n + 1 }, (_, i) => invoice(start + i * W, start + (i + 1) * W, i ? "subscription_cycle" : "subscription_create")).reverse().slice(0, listed);
      for (const w of plan(sub({ unit: "week", start, anchor: start, period_start: start + n * W, period_end: start + (n + 1) * W }), invoices, now)) if (w.kind === "reminder" && w.send_at <= now) out.add(w.facts.when.at);
    }
    return [...out];
  };
  const all = reminded(1e9);
  assert.equal(all.length, 8);
  assert.deepEqual(reminded(100), all);
});

test("a yearly renewal close to midnight gets the early reminder every year, whatever the clocks do", () => {
  const at = (y: number) => S(`${y}-03-27T23:30:00Z`);
  for (const y of [2028, 2029, 2030]) {
    const paid = Array.from({ length: y - 2027 }, (_, i) => invoice(at(2027 + i), at(2028 + i), i ? "subscription_cycle" : "subscription_create"));
    assert.ok(plan(sub({ unit: "year", start: at(2027), anchor: at(2027), period_start: at(y - 1), period_end: at(y) }), paid, at(y) - 60 * DAY).some((w) => w.kind === "early_reminder" && w.facts.when.at === at(y)), `${y}`);
  }
});

test("a one-day trial: the reminder goes out halfway, not at the moment of the payment", () => {
  const start = S("2027-02-01T10:00:00Z");
  const r = plan(sub({ status: "trialing", start, anchor: start + DAY, trial_start: start, trial_end: start + DAY, period_start: start, period_end: start + DAY }), [], start).find((w) => w.kind === "reminder")!;
  assert.equal(r.send_at, start + DAY / 2);
});

test("a paused subscription is not charged, so nothing announces a payment", () => {
  const start = S("2027-02-01T10:00:00Z"), end = S("2027-02-15T10:00:00Z");
  assert.deepEqual(plan(sub({ status: "paused", start, anchor: end, trial_start: start, trial_end: end, period_start: end, period_end: S("2027-03-15T10:00:00Z") }), [], end + DAY), []);
});
