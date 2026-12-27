// Generated from functions-src/ by `npm run bundle`. Edit there, not here.
// functions-src/lib/deno.ts
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import Stripe2 from "npm:stripe@23.4.0";

// functions-src/lib/uk-rules.ts
var LONDON = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
var londonDay = (at) => LONDON.format(at);
var utc = (d) => Date.parse(`${d}T00:00:00Z`);
var iso = (ms) => new Date(ms).toISOString().slice(0, 10);
var addDays = (d, n) => iso(utc(d) + n * 864e5);
var daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / 864e5);
function addMonths(d, n) {
  const [y, m, day2] = d.split("-").map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return iso(Date.UTC(y, m - 1 + n, Math.min(day2, last)));
}
function lastDay(first, months) {
  const same = addMonths(first, months);
  return same.slice(8) === first.slice(8) ? addDays(same, -1) : same;
}
var RULES_FROM = "2027-01-01";
var initialCoolingOffEnds = (made) => addDays(made, 14);
function noticesOwed(s) {
  const renewals = s.payments.map((p, i) => ({ ...p, next: s.payments[i + 1]?.day ?? (s.lastDay ? addDays(s.lastDay, 1) : null) })).filter((p, i) => i > 0 && p.price > 0);
  const loud = renewals.filter((p) => !p.quiet);
  const needed = [];
  for (let since = s.made; ; ) {
    const later = loud.filter((p) => p.day > since);
    const end = lastDay(addDays(since, 1), 6);
    const rise = later.find((p) => p.rises);
    const usual = later.findLast((p) => p.day <= end) ?? later[0];
    const next = rise && usual && rise.day < usual.day ? rise : usual;
    if (!next) break;
    needed.push(next);
    since = next.day;
  }
  return {
    // 4.4.2: an additional, earlier one when the contract renews for 12 months or longer.
    reminders: needed.map((p) => ({ payment: p.day, earlier: !!p.next && p.next >= addMonths(p.day, 12) })),
    // 6.3: after the introduction, and when the next payment (or the end) lies beyond the 12 months that begin the day before.
    coolingOff: renewals.filter((p) => p.endsIntro || p.next && p.next > lastDay(addDays(p.day, -1), 12)).map((p) => ({ first: p.day, last: addDays(p.day, 14) }))
  };
}
var sendOn = (from, payment, days, early) => {
  const gap = daysBetween(from, payment);
  return addDays(payment, -Math.min(days, early ? gap : Math.floor(gap / 2)));
};
function refundFor(paid, periodStart, nextPeriod, cancelled, keepNothing) {
  if (keepNothing) return paid;
  const total = daysBetween(periodStart, nextPeriod);
  const used = Math.min(total, Math.max(0, daysBetween(periodStart, cancelled) + 1));
  return paid - Math.floor(paid * used / total);
}

// functions-src/lib/notices.ts
var HOUR = 3600;
var DAY = 86400;
var day = (s) => londonDay(s * 1e3);
function fromAnchor(anchor, unit, count, times) {
  if (unit === "day" || unit === "week") return anchor + count * times * (unit === "week" ? 7 : 1) * DAY;
  const d = new Date(anchor * 1e3);
  const months = d.getUTCMonth() + count * times * (unit === "year" ? 12 : 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), months + 1, 0)).getUTCDate();
  return Date.UTC(d.getUTCFullYear(), months, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1e3;
}
var stopsAt = (s) => s.ended_at && s.cancels_at ? Math.min(s.ended_at, s.cancels_at) : s.ended_at ?? s.cancels_at;
var leftByChoice = (s) => s.asked !== null && s.why !== "payment_failed" && s.why !== "payment_disputed";
var unpaid = (s) => s.status === "past_due" || s.status === "unpaid";
var runsUntil = (seen) => Object.fromEntries(seen.subs.filter((s) => s.status !== "paused").map((s) => [s.id, stopsAt(s)]));
function payments(s, invoices, now) {
  const paid = invoices.filter((i) => i.sub === s.id && i.starts !== null).sort((a, b) => a.starts - b.starts);
  const first = paid.find((i) => i.reason === "subscription_create");
  const list2 = [{ at: s.start, day: day(s.start), price: first?.paid ?? 0 }];
  const add = (at, price) => {
    const last = list2.at(-1);
    if (at - last.at < 12 * HOUR || day(at) === last.day) return;
    const afterTrial = s.trial_end !== null && Math.abs(at - s.trial_end) < HOUR;
    list2.push({ at, day: day(at), price, rises: afterTrial, endsIntro: afterTrial });
  };
  const known = paid.find((i) => i.reason === "subscription_cycle")?.starts ?? s.period_start;
  if (known !== null && s.price > 0) for (let n = 0, at = s.anchor; at < known - 12 * HOUR; at = fromAnchor(s.anchor, s.unit, s.count, ++n)) add(at, s.price);
  for (const i of paid) if (i.reason === "subscription_cycle") add(i.starts, i.paid);
  if (s.period_start !== null && s.status !== "trialing" && s.period_start >= (s.trial_end ?? s.start) - HOUR) add(s.period_start, s.price);
  for (let n = 0, beyond = 0; beyond < 2; n++) {
    const at = fromAnchor(s.anchor, s.unit, s.count, n);
    if (at < (s.period_end ?? now) - HOUR) continue;
    add(at, s.price);
    if (at > now + 425 * DAY) beyond++;
  }
  return list2;
}
function wantedNotices(seen, now, rulesFrom, set) {
  const out = [];
  for (const s of seen.subs) {
    if (s.status.startsWith("incomplete") || day(s.start) < rulesFrom) continue;
    const list2 = payments(s, seen.invoices, now);
    const owed = noticesOwed({ made: list2[0].day, payments: list2 });
    const stop = stopsAt(s);
    const base = { currency: s.currency, every: s.count === 1 ? `every ${s.unit}` : `every ${s.count} ${s.unit}s` };
    const facts = (i) => {
      const p = list2[i], earlier = list2.slice(1, i).findLast((x) => x.price > 0);
      return { ...base, when: { at: p.at, next: list2[i + 1].at }, price: p.price, before: earlier?.price ?? (list2[0].price > 0 ? list2[0].price : null), trial: p.endsIntro };
    };
    const isPaid = (at) => seen.invoices.some((x) => x.sub === s.id && x.starts !== null && Math.abs(x.starts - at) < 12 * HOUR);
    const forAYear = s.unit === "year" || s.unit === "month" && s.count >= 12;
    const happens = (at) => stop === null || at < stop - 60;
    for (const r of s.status === "paused" ? [] : owed.reminders) {
      const i = list2.findIndex((p2) => p2.day === r.payment);
      const p = list2[i];
      if (p.at <= now || !happens(p.at) || i === list2.length - 1) continue;
      const send = (days, early) => {
        const ahead = daysBetween(sendOn(list2[i - 1].day, p.day, days, early), p.day) * DAY;
        return p.at - (ahead || Math.floor((p.at - list2[i - 1].at) / 2));
      };
      out.push({ kind: "reminder", sub: s.id, send_at: send(set.reminder_days, false), section: "4.4", facts: facts(i) });
      if (r.earlier || forAYear) out.push({ kind: "early_reminder", sub: s.id, send_at: send(set.early_reminder_days, true), section: "4.4.2", facts: facts(i) });
    }
    for (const c of s.status === "paused" ? [] : owed.coolingOff) {
      const i = list2.findIndex((p2) => p2.day === c.first);
      const p = list2[i];
      if (p.at > now || (s.period_start ?? 0) < p.at - HOUR || !happens(p.at) || s.ended_at !== null || now > p.at + 379 * DAY) continue;
      out.push({ kind: "cooling_off", sub: s.id, send_at: p.at, section: "6.4", facts: { ...facts(i), kept: set.cooling_off_refund, unpaid: !isPaid(p.at) } });
    }
    if (leftByChoice(s) && stop !== null) {
      const atOnce = s.ended_at !== null && s.cancels_at === null;
      out.push({ kind: "end", sub: s.id, send_at: s.asked, section: "4.6", facts: { ...base, when: { at: stop, asked: atOnce ? stop : s.asked }, price: s.price, before: null, unpaid: unpaid(s) } });
    }
  }
  return out;
}
function coolingOffNow(seen, now, rulesFrom, sent) {
  const today = day(now);
  for (const s of seen.subs) {
    if (!["active", "trialing", "past_due"].includes(s.status) || s.ended_at !== null || day(s.start) < rulesFrom) continue;
    const last = initialCoolingOffEnds(day(s.start));
    if (today <= last) return { sub: s, window: { which: "initial", from: s.start, last } };
    const list2 = payments(s, seen.invoices, now);
    const owed = noticesOwed({ made: list2[0].day, payments: list2 });
    for (const c of owed.coolingOff.toReversed()) {
      const p = list2.find((x) => x.day === c.first);
      if (p.at > now) continue;
      const notice = sent.find((n) => n.about === c.first);
      const last2 = notice ? coolingOffEnds(p.at, notice.sent_at) : addDays(c.last, 365);
      if (today <= last2) return { sub: s, window: { which: "renewal", from: p.at, last: last2 } };
    }
  }
  return null;
}
var coolingOffEnds = (renewedAt, sentAt) => addDays(day(Math.max(renewedAt, sentAt)), 14);
var LONG = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" });
var TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
var long = (s) => LONG.format(s * 1e3);
var longDay = (d) => LONG.format(Date.parse(`${d}T12:00:00Z`));
var money = (amount, currency) => new Intl.NumberFormat("en-GB", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: amount % 100 ? 2 : 0 }).format(amount / 100);
function letter(kind, f, sentAt, cancelUrl2) {
  const pays = money(f.price, f.currency), at = long(f.when.at), name = "Find the quote Pro";
  if (kind === "end") {
    const now = f.when.asked === f.when.at;
    return {
      subject: `Your ${name} subscription ${now ? "ended" : "ends"} on ${at}`,
      text: [
        `You cancelled your ${name} subscription. ${now ? `It ended on ${at}.` : `It ends on ${at} at ${TIME.format(f.when.at * 1e3)}${f.unpaid ? "" : ", and you can use Pro until then"}.`}`,
        f.unpaid && !now ? "Your last payment was declined, so Pro is paused. That payment is still open and may be tried again. No payment will be taken for any time after that." : "No further subscription payment will be taken."
      ].join("\n\n")
    };
  }
  if (kind === "cooling_off") {
    const first = long(f.when.at), last = longDay(coolingOffEnds(f.when.at, sentAt));
    const late = coolingOffEnds(f.when.at, sentAt) > addDays(day(f.when.at), 14);
    return {
      subject: `You can cancel ${name} until ${last} and get money back`,
      text: [
        `Your ${name} subscription is continuing. ${f.trial ? "The free period ended" : "It renewed"} on ${first}.`,
        `You have a 14-day cooling-off period. It began on ${first} and ends on ${last}. Until then you can cancel without a reason and without a penalty.${late ? " We sent this notice late, so your period has been extended." : ""}`,
        `How: open ${cancelUrl2} and press "Cancel and get a refund".`,
        `What happens then: the subscription ends at once. ${f.unpaid ? `Your payment of ${pays} has not gone through, so there is nothing to refund yet. If it goes through before you cancel, we refund ` : "We refund "}${f.kept === "nothing" ? `the whole ${pays}.` : `the payment of ${pays}, less a share for each day from the renewal to the day you cancel, because you could use the service on those days.`} The refund goes to the card you paid with. There are no goods to return.`
      ].join("\n\n")
    };
  }
  const rise = f.before !== null && f.price > f.before;
  return {
    subject: `Reminder: ${pays} will be taken for ${name} on ${at}`,
    text: [
      `Your ${name} subscription renews automatically. ${pays} will be taken on ${at} unless you cancel before then.`,
      ...f.told === void 0 ? [] : [`This replaces our earlier reminder, which said ${money(f.told, f.currency)}. The price has changed since.`],
      f.trial ? "This is the first payment after your free period." : f.before === null ? "This is the first renewal payment." : rise ? `The previous payment was ${money(f.before, f.currency)}, so this one is ${money(f.price - f.before, f.currency)} higher.` : f.price === f.before ? `The previous payment was also ${pays}.` : `The previous payment was ${money(f.before, f.currency)}.`,
      `After that you pay at least ${pays} ${f.every}. The next payment is on ${long(f.when.next)}. If you don't cancel before ${at}, the least you will pay in total from then on is ${pays}, because you can cancel before every payment.`,
      `To stop it, open ${cancelUrl2} and press "Cancel subscription" before ${at} at ${TIME.format(f.when.at * 1e3)}. You need no email and no call.`
    ].join("\n\n")
  };
}

// functions-src/lib/types.ts
async function rpc(db, name, args = {}) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

// functions-src/lib/outbox.ts
var mailbox = (db) => ({
  async send(m) {
    const { error } = await db.from("mailbox").upsert({ id: m.id, user_id: m.userId, subject: m.subject, body: m.text, sent_at: new Date(m.at * 1e3).toISOString() }, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
    const kept = await db.from("mailbox").select("sent_at").eq("id", m.id).single();
    if (kept.error) throw new Error(kept.error.message);
    return Date.parse(kept.data.sent_at) / 1e3;
  }
});
var cancelUrl = (deps2) => `${deps2.env.appUrl}/#/billing/cancel`;
async function sendDue(deps2, userId, now = deps2.now()) {
  let sent = 0;
  for (; ; ) {
    const [n] = await rpc(deps2.db, "claim_notice", { p_user: userId, p_now: now });
    if (!n) return sent;
    const { subject, text } = letter(n.kind, n.facts, now, cancelUrl(deps2));
    const accepted = await deps2.mail.send({ id: n.id, userId, subject, text, at: now });
    if (await rpc(deps2.db, "finish_notice", { p_id: n.id, p_attempt: n.attempt, p_sent: accepted })) sent++;
  }
}

// functions-src/lib/simulated-stripe.ts
import Stripe from "npm:stripe@23.4.0";
var PRICE = { subscription: 900, payment: 500 };
var MONTH = 30 * 86400;
var LISTED = { subscriptions: "subscription", invoices: "invoice", payment_intents: "payment_intent", "checkout/sessions": "session" };
var PREFIX = { customer: "cus", subscription: "sub", invoice: "in", payment_intent: "pi", session: "cs" };
var random = () => crypto.randomUUID().replaceAll("-", "").slice(0, 24);
var newId = (kind, tail = random()) => `${PREFIX[kind]}_sim_${tail}`;
var list = (data) => ({ object: "list", data, has_more: false });
async function readBooks(db, customer) {
  const { data, error } = await db.from("simulated_objects").select("id, kind, customer, version, data").eq("customer", customer).order("seq", { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  return data;
}
var commit = (db, rows) => rpc(db, "simulated_commit", { p_rows: rows });
var asStripe = ({ kind, data }) => kind !== "subscription" ? data : {
  canceled_at: null,
  ended_at: null,
  ...data,
  currency: "usd",
  start_date: data.created,
  billing_cycle_anchor: data.items.data[0].current_period_end,
  trial_start: null,
  trial_end: null,
  cancellation_details: { reason: data.canceled_at ? "cancellation_requested" : null },
  items: list(data.items.data.map((i) => ({
    ...i,
    quantity: 1,
    current_period_start: i.current_period_end - MONTH,
    price: { unit_amount: PRICE.subscription, recurring: { interval: "month", interval_count: 1 } }
  })))
};
function simulatedStripe(db, appUrl) {
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_simulated" } });
  const no = (status, code, message) => answer(status, { error: { type: "invalid_request_error", code, message } });
  const get = async (id, kind) => {
    const { data, error } = await db.from("simulated_objects").select("id, kind, customer, version, data").eq("id", id).eq("kind", kind).maybeSingle();
    if (error) throw new Error(error.message);
    return data;
  };
  const create = async (kind, key, make) => {
    const tail = key ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("") : random();
    const id = newId(kind, tail);
    const row = { id, kind, version: 0, ...make(id) };
    return answer(200, await commit(db, [row]) ? row.data : (await get(id, kind)).data);
  };
  const serve2 = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const path = u.pathname.replace("/v1/", "");
    const form = new URLSearchParams(String(init.body ?? ""));
    const key = new Headers(init.headers).get("idempotency-key");
    const kind = LISTED[path];
    if (method === "GET" && kind) {
      const customer = u.searchParams.get("customer") ?? "";
      if (!await get(customer, "customer")) return no(404, "resource_missing", "No such customer");
      const status = u.searchParams.get("status");
      return answer(200, list((await readBooks(db, customer)).filter((r) => r.kind === kind && (!status || status === "all" || r.data.status === status)).slice(0, 100).map(asStripe)));
    }
    if (method === "POST" && path === "customers")
      return create("customer", key, (id) => ({ customer: id, data: { id, object: "customer", metadata: { user_id: form.get("metadata[user_id]") } } }));
    if (method === "POST" && path === "checkout/sessions")
      return create("session", key, (id) => ({
        customer: form.get("customer"),
        data: {
          id,
          object: "checkout.session",
          customer: form.get("customer"),
          mode: form.get("mode"),
          status: "open",
          payment_status: "unpaid",
          url: `${appUrl}/#/simulated/pay/${id}`,
          intent_metadata: { kind: form.get("payment_intent_data[metadata][kind]"), credits: form.get("payment_intent_data[metadata][credits]") }
        }
      }));
    if (method === "POST" && path === "billing_portal/sessions") return answer(200, { id: `bps_sim_${random()}`, object: "billing_portal.session", url: `${appUrl}/#/simulated/stripe` });
    if (method === "POST" && path === "refunds") {
      const paid = await get(form.get("payment_intent") ?? "", "payment_intent");
      const charge = paid?.data.latest_charge, amount = Number(form.get("amount"));
      if (!paid || !(amount > 0) || charge.amount_refunded + amount > charge.amount) return no(400, "charge_already_refunded", "Refund is larger than what is left");
      charge.amount_refunded += amount;
      return await commit(db, [paid]) ? answer(200, { id: `re_sim_${random()}`, object: "refund", amount, status: "succeeded" }) : no(409, "lock_timeout", "The object changed at the same moment");
    }
    const one = /^(customers|subscriptions|payment_intents|checkout\/sessions)\/([^/]+)(\/expire)?$/.exec(path);
    const row = one && await get(one[2], one[1] === "customers" ? "customer" : one[1] === "subscriptions" ? "subscription" : one[1] === "payment_intents" ? "payment_intent" : "session");
    if (!row) return no(404, "resource_missing", `No such object: ${method} ${path}`);
    if (method === "GET") return answer(200, asStripe(row));
    const now = Math.floor(Date.now() / 1e3);
    if (method === "DELETE" && row.kind === "subscription") {
      if (row.data.status === "canceled") return no(404, "resource_missing", "No such subscription");
      Object.assign(row.data, { status: "canceled", ended_at: now, canceled_at: row.data.canceled_at ?? now, cancel_at: null });
    } else if (method === "POST" && row.kind === "subscription" && form.has("cancel_at_period_end")) {
      if (row.data.status === "canceled") return no(400, "subscription_canceled", "A canceled subscription can't be changed");
      const on = form.get("cancel_at_period_end") === "true";
      Object.assign(row.data, { cancel_at_period_end: on, cancel_at: on ? row.data.items.data[0].current_period_end : null, canceled_at: on ? now : null });
    } else if (method === "POST" && one[3] && row.kind === "session") {
      if (row.data.status !== "open") return no(400, "session_not_open", "Only open sessions can be expired");
      row.data.status = "expired";
    } else return no(404, "resource_missing", `Not simulated: ${method} ${path}`);
    return await commit(db, [row]) ? answer(200, asStripe(row)) : no(409, "lock_timeout", "The object changed at the same moment");
  };
  return new Stripe("sk_test_simulated", { maxNetworkRetries: 1, httpClient: Stripe.createFetchHttpClient(serve2) });
}

// functions-src/lib/stripe.ts
var idOf = (x) => typeof x === "string" ? x : x?.id ?? null;
var missing = (e) => e?.code === "resource_missing";
var STILL_LIVE = /* @__PURE__ */ new Set(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"]);
async function onlyIfDeleted(stripe, customer, error) {
  if (!missing(error)) throw error;
  if (customer.startsWith("cus_sim_")) return;
  const found = await stripe.customers.retrieve(customer).catch(() => null);
  if (!found?.deleted) throw new Error("this Stripe key does not know the customer");
}
async function readStripe(stripe, customer) {
  try {
    const [subs, invoices, payments2] = await Promise.all([
      stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
      stripe.invoices.list({ customer, status: "paid", limit: 100, expand: ["data.payments"] }),
      stripe.paymentIntents.list({ customer, limit: 100, expand: ["data.latest_charge"] })
    ]);
    const charges = new Map(payments2.data.map((p) => [p.id, p.latest_charge]));
    for (const p of invoices.data[0]?.payments?.data ?? []) {
      const id = idOf(p.payment.payment_intent);
      if (id && !charges.has(id)) charges.set(id, (await stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] })).latest_charge);
    }
    return {
      subs: subs.data.map((s) => ({
        id: s.id,
        status: s.status,
        created: s.created,
        period_end: Math.max(0, ...s.items.data.map((i) => i.current_period_end)) || null,
        cancels_at: s.cancel_at ?? (s.cancel_at_period_end ? Math.max(...s.items.data.map((i) => i.current_period_end)) : null),
        start: s.start_date,
        period_start: Math.max(0, ...s.items.data.map((i) => i.current_period_start)) || null,
        anchor: s.billing_cycle_anchor,
        trial_start: s.trial_start,
        trial_end: s.trial_end,
        asked: s.canceled_at,
        ended_at: s.ended_at,
        why: s.cancellation_details?.reason ?? null,
        price: s.items.data.reduce((sum, i) => sum + (i.price.unit_amount ?? 0) * (i.quantity ?? 1), 0),
        currency: s.currency,
        unit: s.items.data[0]?.price.recurring?.interval ?? "month",
        count: s.items.data[0]?.price.recurring?.interval_count ?? 1
      })),
      invoices: invoices.data.filter((i) => i.amount_paid > 0).map((i) => {
        const intents = (i.payments?.data ?? []).map((p) => idOf(p.payment.payment_intent)).filter((id) => id !== null);
        const period = i.lines.data.reduce((a, l) => l.period.end > a.end ? l.period : a, { start: 0, end: 0 });
        const paidWith = intents.map((id) => charges.get(id)).filter((c) => !!c);
        return {
          id: i.id,
          sub: idOf(i.parent?.subscription_details?.subscription),
          created: i.created,
          period_end: period.end,
          starts: period.start || null,
          reason: i.billing_reason,
          intent: intents[0] ?? null,
          paid: i.amount_paid,
          refunded: intents.every((id) => charges.has(id)) ? paidWith.reduce((sum, c) => sum + c.amount_refunded, 0) : null,
          disputed: paidWith.some((c) => c.disputed)
        };
      }),
      topups: payments2.data.filter((p) => p.status === "succeeded" && p.metadata.kind === "topup").map((p) => {
        const charge = p.latest_charge;
        return { id: p.id, credits: Number(p.metadata.credits), paid: p.amount_received, refunded: charge?.amount_refunded ?? 0, disputed: charge?.disputed ?? false };
      })
    };
  } catch (error) {
    await onlyIfDeleted(stripe, customer, error);
    return { subs: [], invoices: [], topups: [] };
  }
}
async function stopAllPayments(stripe, customer) {
  try {
    const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
    for (const s of open.data) {
      await stripe.checkout.sessions.expire(s.id).catch(async (error) => {
        if ((await stripe.checkout.sessions.retrieve(s.id)).status === "open") throw error;
      });
    }
    const subs = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    for (const s of subs.data) {
      if (!STILL_LIVE.has(s.status)) continue;
      await stripe.subscriptions.cancel(s.id).catch((error) => {
        if (!missing(error)) throw error;
      });
    }
  } catch (error) {
    await onlyIfDeleted(stripe, customer, error);
  }
}
var isTestKey = (key) => /^[a-z]+_test_/.test(key);

// functions-src/lib/deno.ts
function need(name) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing secret ${name}: add it under Edge Functions > Secrets`);
  return value;
}
function serviceKey() {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  return keys && JSON.parse(keys).default || need("SUPABASE_SERVICE_ROLE_KEY");
}
var deps;
var model;
function build() {
  const db = createClient(need("SUPABASE_URL"), serviceKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const appUrl = need("APP_URL").replace(/\/$/, "");
  const key = Deno.env.get("STRIPE_SECRET_KEY")?.trim();
  if (key && !isTestKey(key)) throw new Error("STRIPE_SECRET_KEY is not a test key. This demo never takes real money.");
  return {
    db,
    stripe: key ? new Stripe2(key, { httpClient: Stripe2.createFetchHttpClient(), maxNetworkRetries: 1, timeout: 15e3 }) : simulatedStripe(db, appUrl),
    simulated: key ? null : {
      deliver: async (payload, signature) => (await fetch(`${need("SUPABASE_URL")}/functions/v1/stripe-webhook`, { method: "POST", headers: { "stripe-signature": signature }, body: payload })).status
    },
    mail: mailbox(db),
    now: () => Math.floor(Date.now() / 1e3),
    embed: async (text) => (model ??= new Supabase.ai.Session("gte-small")).run(text, { mean_pool: true, normalize: true }),
    env: {
      webhookSecret: need("STRIPE_WEBHOOK_SECRET"),
      sweepSecret: need("SWEEP_SECRET"),
      proPrice: key ? need("STRIPE_PRICE_PRO") : "price_simulated_pro",
      topupPrice: key ? need("STRIPE_PRICE_TOPUP") : "price_simulated_topup",
      appUrl,
      // The simulation lets months pass by moving the past back, so its contracts would soon look older than the rules.
      noticeRulesFrom: key ? RULES_FROM : "2000-01-01"
    }
  };
}
var serve = (handler) => Deno.serve(async (req) => {
  try {
    return await handler(req, deps ??= build());
  } catch (error) {
    console.error(error instanceof Error ? error.message : "unknown error");
    return new Response(JSON.stringify({ error: "Something went wrong on our side." }), { status: 500, headers: { "content-type": "application/json" } });
  }
});

// functions-src/lib/http.ts
var Refused = class extends Error {
  status;
  code;
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
};
var cors = (appUrl) => ({
  "access-control-allow-origin": appUrl,
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
  vary: "origin"
});
var json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
async function forBrowser(req, deps2, run) {
  const headers = cors(deps2.env.appUrl);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  try {
    if (req.method !== "POST") throw new Refused(405, "method", "Use POST.");
    const body = async () => {
      const read = await req.json().catch(() => null);
      if (!read || typeof read !== "object" || Array.isArray(read)) throw new Refused(400, "bad_json", "Send a JSON object.");
      return read;
    };
    return json(await run(body), 200, headers);
  } catch (error) {
    if (error instanceof Refused) return json({ error: error.message, code: error.code }, error.status, headers);
    console.error(error instanceof Error ? error.message : "unknown error");
    return json({ error: "Something went wrong on our side. Try again.", code: "server" }, 500, headers);
  }
}
var forPerson = (req, deps2, run) => forBrowser(req, deps2, async (body) => {
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const { data, error } = token ? await deps2.db.auth.getUser(token) : { data: { user: null }, error: null };
  if (error || !data.user) throw new Refused(401, "signed_out", "Sign in first.");
  return run(data.user.id, await body(), data.user.email);
});

// functions-src/lib/sync.ts
async function syncAccount(deps2, userId, customer, cause, eventType) {
  let changed = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const ticket = await rpc(deps2.db, "take_ticket");
    const seen = await readStripe(deps2.stripe, customer);
    const result = await rpc(deps2.db, "apply_billing", {
      p_user: userId,
      p_ticket: ticket,
      p_seen: seen,
      p_cause: cause,
      p_event: eventType ?? null
    });
    if (result.state === "stale") continue;
    changed ||= !!result.changed;
    if (result.state === "gone") {
      await stopAllPayments(deps2.stripe, customer);
      return result;
    }
    const settings = await deps2.db.from("settings").select("reminder_days, early_reminder_days, cooling_off_refund").single();
    if (settings.error) throw new Error(settings.error.message);
    const now = deps2.now();
    const planned = await rpc(deps2.db, "plan_notices", { p_user: userId, p_ticket: ticket, p_wanted: wantedNotices(seen, now, deps2.env.noticeRulesFrom, settings.data), p_until: runsUntil(seen), p_now: now });
    if (planned === "stale") continue;
    if (result.closing) await stopAllPayments(deps2.stripe, customer);
    return { ...result, changed, seen };
  }
  throw new Error("the account kept changing while we read Stripe");
}

// functions-src/lib/leaving.ts
async function look(deps2, userId, customer) {
  const { seen } = await syncAccount(deps2, userId, customer, "person");
  if (!seen) throw new Refused(403, "closing", "This account is closed.");
  return seen;
}
var tell = (deps2, userId) => sendDue(deps2, userId).catch((e) => console.error("notice:", e instanceof Error ? e.message : "unknown"));
var unlessGone = (e) => {
  if (e.code !== "resource_missing") throw e;
};
var running = (seen) => seen.subs.find((s) => ["active", "trialing", "past_due", "unpaid", "paused"].includes(s.status) && s.ended_at === null);
async function setRenewal(deps2, userId, customer, renews) {
  const sub = running(await look(deps2, userId, customer));
  if (!sub) throw new Refused(409, "no_subscription", "There is no running subscription.");
  if (sub.cancels_at === null !== renews) {
    if (!renews && unpaid(sub)) await deps2.stripe.subscriptions.cancel(sub.id).catch(unlessGone);
    else await deps2.stripe.subscriptions.update(sub.id, { cancel_at_period_end: !renews });
  }
  await look(deps2, userId, customer);
  await tell(deps2, userId);
}
async function coolingOffOffer(deps2, userId, seen) {
  const letters = await deps2.db.from("notices").select("about, sent_at, facts").eq("user_id", userId).eq("kind", "cooling_off").eq("status", "sent");
  if (letters.error) throw new Error(letters.error.message);
  const sent = letters.data.map((n) => ({ about: n.about, sent_at: Date.parse(n.sent_at) / 1e3, kept: n.facts.kept }));
  const now = deps2.now();
  const found = coolingOffNow(seen, now, deps2.env.noticeRulesFrom, sent);
  if (!found) return null;
  const { sub, window } = found;
  const notice = window.which === "renewal" ? sent.find((n) => n.about === londonDay(window.from * 1e3)) : void 0;
  const refunds = seen.invoices.filter((i) => i.sub === sub.id && i.starts !== null && i.starts >= window.from - 3600 && i.intent && i.refunded !== null).map((i) => {
    const due = refundFor(i.paid, londonDay(i.starts * 1e3), londonDay(i.period_end * 1e3), londonDay(now * 1e3), notice?.kept !== "used_days");
    return { invoice: i.id, intent: i.intent, amount: Math.max(0, Math.min(due, i.paid - i.refunded)), before: i.refunded };
  });
  return { sub, window, refunds, total: refunds.reduce((sum, r) => sum + r.amount, 0) };
}
async function coolOff(deps2, userId, customer) {
  const offer = await coolingOffOffer(deps2, userId, await look(deps2, userId, customer));
  if (!offer) throw new Refused(409, "no_cooling_off", "There is no cooling-off period right now. You can still cancel, and nothing more will be taken.");
  const job = await rpc(deps2.db, "start_leaving", { p_user: userId, p_sub: offer.sub.id, p_refunds: offer.refunds, p_since: offer.window.from, p_now: deps2.now() });
  await finishLeaving(deps2, job);
  await look(deps2, userId, customer);
  await tell(deps2, userId);
  return { refunded: job.refunds.reduce((sum, r) => sum + r.amount, 0), currency: offer.sub.currency };
}
async function paidMeanwhile(deps2, job) {
  const { data, error } = await deps2.db.from("accounts").select("stripe_customer_id").eq("user_id", job.user_id).single();
  if (error) throw new Error(error.message);
  const known = new Set(job.refunds.map((r) => r.invoice)), since = Date.parse(job.since) / 1e3 - 3600;
  return (await readStripe(deps2.stripe, data.stripe_customer_id)).invoices.filter((i) => i.sub === job.subscription_id && !known.has(i.id) && i.starts !== null && i.starts >= since && i.intent && i.refunded !== null).map((i) => ({ invoice: i.id, intent: i.intent, amount: i.paid - i.refunded, before: i.refunded }));
}
async function finishLeaving(deps2, job) {
  await deps2.stripe.subscriptions.cancel(job.subscription_id).catch(unlessGone);
  for (const r of [...job.refunds, ...await paidMeanwhile(deps2, job)]) {
    if (r.amount <= 0) continue;
    const { latest_charge } = await deps2.stripe.paymentIntents.retrieve(r.intent, { expand: ["latest_charge"] });
    if (!latest_charge || typeof latest_charge === "string") throw new Error("Stripe did not show the payment to refund");
    if (latest_charge.amount_refunded >= r.before + r.amount) continue;
    const amount = Math.min(r.amount, latest_charge.amount - latest_charge.amount_refunded);
    await deps2.stripe.refunds.create({ payment_intent: r.intent, amount }, { idempotencyKey: `cooling-off:${job.subscription_id}:${r.invoice}:${amount}` });
  }
  await rpc(deps2.db, "finish_leaving", { p_sub: job.subscription_id, p_now: deps2.now() });
}

// functions-src/billing.ts
async function customerFor(deps2, userId, email, known) {
  if (known) return known;
  const made = await deps2.stripe.customers.create({ email, metadata: { user_id: userId } }, { idempotencyKey: `customer:${userId}` });
  const linked = await rpc(deps2.db, "link_customer", { p_user: userId, p_customer: made.id });
  if (!linked) throw new Refused(403, "closing", "This account is closed.");
  return linked;
}
var handleBilling = (req, deps2) => forPerson(req, deps2, async (userId, body, email) => {
  const { data: account, error } = await deps2.db.from("accounts").select("stripe_customer_id, closing").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!account || account.closing) throw new Refused(403, "closing", "This account is closed.");
  const back = `${deps2.env.appUrl}/#/billing`;
  if (body.action === "portal") {
    if (!account.stripe_customer_id) throw new Refused(409, "no_billing", "There is nothing to manage yet.");
    return { url: (await deps2.stripe.billingPortal.sessions.create({ customer: account.stripe_customer_id, return_url: back })).url };
  }
  if (body.action === "refresh") {
    if (!account.stripe_customer_id) return { plan: "free" };
    return { plan: (await syncAccount(deps2, userId, account.stripe_customer_id, "person")).plan };
  }
  if (body.action === "cancel" || body.action === "keep" || body.action === "leaving" || body.action === "cool_off") {
    const known = account.stripe_customer_id;
    if (!known) throw new Refused(409, "no_subscription", "There is no running subscription.");
    if (body.action === "cool_off") return coolOff(deps2, userId, known);
    if (body.action !== "leaving") {
      await setRenewal(deps2, userId, known, body.action === "keep");
      return { done: true };
    }
    const { seen } = await syncAccount(deps2, userId, known, "person");
    const offer = seen && await coolingOffOffer(deps2, userId, seen);
    return { cooling_off: offer ? { which: offer.window.which, last: offer.window.last, refund: offer.total, currency: offer.sub.currency } : null };
  }
  if (body.action !== "subscribe" && body.action !== "topup") throw new Refused(400, "bad_action", "Unknown action.");
  const customer = await customerFor(deps2, userId, email, account.stripe_customer_id);
  const mode = body.action === "subscribe" ? "subscription" : "payment";
  const recent = (await deps2.stripe.checkout.sessions.list({ customer, limit: 100 })).data.filter((s) => s.mode === mode);
  if (mode === "subscription") {
    await syncAccount(deps2, userId, customer, "person");
    const { data: now, error: readError } = await deps2.db.from("accounts").select("subscription_status").eq("user_id", userId).single();
    if (readError) throw new Error(readError.message);
    if (["active", "trialing", "past_due", "unpaid", "paused"].includes(now.subscription_status ?? "")) {
      throw new Refused(409, "already_subscribed", "You already have a subscription. Use “Manage billing” to change it.");
    }
  }
  if (recent[0]?.status === "open" && recent[0].url) return { url: recent[0].url };
  const credits = await deps2.db.from("settings").select("topup_credits").single();
  if (credits.error) throw new Error(credits.error.message);
  const session = await deps2.stripe.checkout.sessions.create(
    {
      mode,
      customer,
      client_reference_id: userId,
      line_items: [{ price: mode === "subscription" ? deps2.env.proPrice : deps2.env.topupPrice, quantity: 1 }],
      ...mode === "payment" ? { payment_intent_data: { metadata: { kind: "topup", credits: String(credits.data.topup_credits) } } } : {},
      success_url: `${back}?paid=1`,
      cancel_url: back
    },
    { idempotencyKey: `checkout:${mode}:${userId}:${recent[0]?.id ?? "first"}` }
  );
  const still = await deps2.db.from("accounts").select("closing").eq("user_id", userId).maybeSingle();
  if (still.error) throw new Error(still.error.message);
  if (!still.data || still.data.closing) {
    await stopAllPayments(deps2.stripe, customer);
    throw new Refused(403, "closing", "This account is closed.");
  }
  if (!session.url) throw new Error("Stripe gave no checkout page");
  return { url: session.url };
});

// functions-src/entries/billing.ts
serve(handleBilling);
