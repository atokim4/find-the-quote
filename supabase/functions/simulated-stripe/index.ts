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
function happen(books, customer, step, target, now) {
  const changed = /* @__PURE__ */ new Map();
  const messages = [];
  const touch = (row) => {
    const copy = changed.get(row.id) ?? structuredClone(row);
    changed.set(row.id, copy);
    return copy.data;
  };
  const add = (kind, make) => {
    const id = newId(kind);
    const data = make(id);
    changed.set(id, { id, kind, customer, version: 0, data });
    return data;
  };
  const tell = (type, object) => void messages.push({ id: `evt_sim_${random()}`, object: "event", type, created: now, data: { object: structuredClone(object) } });
  const payment = (amount, metadata, paid) => add("payment_intent", (id) => ({
    id,
    object: "payment_intent",
    customer,
    metadata,
    status: paid ? "succeeded" : "requires_payment_method",
    amount_received: paid ? amount : 0,
    latest_charge: { id: `ch_sim_${random()}`, object: "charge", customer, payment_intent: id, amount, amount_refunded: 0, disputed: false, paid }
  }));
  const invoice = (sub, reason, paid) => {
    const intent = payment(PRICE.subscription, {}, paid);
    const made = add("invoice", (id) => ({
      id,
      object: "invoice",
      customer,
      created: now,
      billing_reason: reason,
      status: paid ? "paid" : "open",
      amount_paid: paid ? PRICE.subscription : 0,
      parent: { subscription_details: { subscription: sub.id } },
      lines: list([{ period: { start: now, end: sub.items.data[0].current_period_end } }]),
      payments: list([{ payment: { type: "payment_intent", payment_intent: intent.id } }])
    }));
    tell(paid ? "invoice.paid" : "invoice.payment_failed", made);
  };
  const live = books.find((r) => r.kind === "subscription" && r.data.status !== "canceled");
  const invoicesOf = (sub) => books.filter((r) => r.kind === "invoice" && r.data.parent.subscription_details.subscription === sub.id);
  const end = (sub) => {
    Object.assign(sub, { status: "canceled", ended_at: now, canceled_at: sub.canceled_at ?? now });
    tell("customer.subscription.deleted", sub);
  };
  if (step === "pay") {
    const session = books.find((r) => r.kind === "session" && r.id === target);
    if (session?.data.status !== "open") return null;
    const s = touch(session);
    Object.assign(s, { status: "complete", payment_status: "paid" });
    if (s.mode === "subscription") {
      if (live) return null;
      const sub = add("subscription", (id) => ({
        id,
        object: "subscription",
        customer,
        status: "active",
        created: now,
        cancel_at: null,
        cancel_at_period_end: false,
        items: list([{ current_period_end: now + MONTH }]),
        canceled_at: null,
        ended_at: null
      }));
      tell("customer.subscription.created", sub);
      invoice(sub, "subscription_create", true);
    } else payment(PRICE.payment, s.intent_metadata, true);
    tell("checkout.session.completed", s);
  } else if (step === "refund_full" || step === "refund_half") {
    const paid = books.find((r) => r.kind === "payment_intent" && r.id === target && r.data.status === "succeeded");
    if (!paid || paid.data.latest_charge.amount_refunded >= paid.data.latest_charge.amount) return null;
    const charge = touch(paid).latest_charge;
    charge.amount_refunded = step === "refund_full" ? charge.amount : Math.min(charge.amount, charge.amount_refunded + charge.amount / 2);
    tell("charge.refunded", charge);
  } else {
    if (!live) return null;
    const sub = touch(live);
    const item = sub.items.data[0];
    if (step === "cancel_now") {
      sub.cancel_at = null;
      end(sub);
    } else if (step === "cancel_later" || step === "cancel_undo") {
      const on = step === "cancel_later";
      if (sub.status !== "active" || sub.cancel_at_period_end === on) return null;
      Object.assign(sub, { cancel_at_period_end: on, cancel_at: on ? item.current_period_end : null, canceled_at: on ? now : null });
      tell("customer.subscription.updated", sub);
    } else if (step === "card_replaced") {
      const open = invoicesOf(live).find((i) => i.data.status === "open");
      if (sub.status !== "past_due" || !open) return null;
      const bill = touch(open);
      const intent = books.find((r) => r.id === bill.payments.data[0].payment.payment_intent);
      const paid = touch(intent);
      Object.assign(paid, { status: "succeeded", amount_received: PRICE.subscription });
      paid.latest_charge.paid = true;
      Object.assign(bill, { status: "paid", amount_paid: PRICE.subscription });
      sub.status = "active";
      tell("invoice.paid", bill);
      tell("customer.subscription.updated", sub);
    } else {
      if (sub.status !== "active") return null;
      const shift = item.current_period_end - now;
      sub.created -= shift;
      if (sub.canceled_at) sub.canceled_at -= shift;
      for (const old of invoicesOf(live)) {
        const bill = touch(old);
        bill.created -= shift;
        for (const line of bill.lines.data) Object.assign(line.period, { start: line.period.start - shift, end: line.period.end - shift });
      }
      item.current_period_end = now;
      if (sub.cancel_at_period_end) {
        sub.cancel_at = now;
        end(sub);
      } else {
        item.current_period_end = now + MONTH;
        sub.status = step === "month_paid" ? "active" : "past_due";
        tell("customer.subscription.updated", sub);
        invoice(sub, "subscription_cycle", step === "month_paid");
      }
    }
  }
  return { rows: [...changed.values()], messages };
}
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
    const one2 = /^(customers|subscriptions|payment_intents|checkout\/sessions)\/([^/]+)(\/expire)?$/.exec(path);
    const row = one2 && await get(one2[2], one2[1] === "customers" ? "customer" : one2[1] === "subscriptions" ? "subscription" : one2[1] === "payment_intents" ? "payment_intent" : "session");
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
    } else if (method === "POST" && one2[3] && row.kind === "session") {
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

// functions-src/simulated.ts
import Stripe3 from "npm:stripe@23.4.0";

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

// functions-src/simulated.ts
var STEPS = /* @__PURE__ */ new Set(["pay", "month_paid", "month_declined", "card_replaced", "cancel_later", "cancel_undo", "cancel_now", "refund_full", "refund_half"]);
var ENOUGH = 150;
async function sendUntil(deps2, userId, customer, moment) {
  await syncAccount(deps2, userId, customer, "person");
  const { data, error } = await deps2.db.from("notices").select("send_at").eq("user_id", userId).eq("status", "planned").lte("send_at", new Date(moment * 1e3).toISOString()).order("send_at");
  if (error) throw new Error(error.message);
  for (const n of data) await sendDue(deps2, userId, Math.max(deps2.now(), Date.parse(n.send_at) / 1e3));
}
async function movePast(deps2, userId, seconds) {
  const { data, error } = await deps2.db.from("notices").select("id, kind, facts, sent_at").eq("user_id", userId).eq("status", "sent");
  if (error) throw new Error(error.message);
  const letters = data.map((n) => {
    const facts = n.facts;
    const when = Object.fromEntries(Object.entries(facts.when).map(([k, v]) => [k, v - seconds]));
    if (when.next) when.next = when.at + MONTH;
    return { id: n.id, ...letter(n.kind, { ...facts, when }, Date.parse(n.sent_at) / 1e3 - seconds, cancelUrl(deps2)) };
  });
  await rpc(deps2.db, "shift_notices", { p_user: userId, p_seconds: seconds, p_letters: letters });
}
var handleSimulated = (req, deps2) => forPerson(req, deps2, async (userId, body) => {
  if (!deps2.simulated) throw new Refused(404, "not_simulated", "Payments go through Stripe's own test pages here.");
  const { data: account, error } = await deps2.db.from("accounts").select("stripe_customer_id, closing").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!account || account.closing) throw new Refused(403, "closing", "This account is closed.");
  const customer = account.stripe_customer_id;
  const books = customer ? await readBooks(deps2.db, customer) : [];
  if (body.action === "look") {
    const of = (kind) => books.filter((r) => r.kind === kind).map((r) => r.data);
    return {
      sessions: of("session").map((s) => ({ id: s.id, mode: s.mode, status: s.status })),
      subscription: of("subscription").map((s) => ({ status: s.status, cancels: s.cancel_at_period_end, period_end: s.items.data[0].current_period_end }))[0] ?? null,
      payments: of("payment_intent").filter((p) => p.status === "succeeded").map((p) => ({
        id: p.id,
        what: p.metadata.kind === "topup" ? "topup" : "pro",
        amount: p.latest_charge.amount,
        refunded: p.latest_charge.amount_refunded
      }))
    };
  }
  if (body.action === "do" && body.step === "half_year") Object.assign(body, { step: "month_paid", times: 6 });
  if (body.action !== "do" || !STEPS.has(body.step)) throw new Refused(400, "bad_action", "Unknown action.");
  if (!customer) throw new Refused(409, "no_billing", "Start with a plan or extra credits on the billing page.");
  if (books.length > ENOUGH) throw new Refused(429, "enough", "That is enough payment history for one demo account. Start a new one to go on.");
  if (!await rpc(deps2.db, "count_step", { p_user: userId })) throw new Refused(429, "enough", "That is enough for one day. More steps open at midnight UTC.");
  const messages = [];
  for (let left = body.times === 6 ? 6 : 1; left > 0; left--) messages.push(...await one(deps2, userId, customer, body.step, body));
  return { messages };
});
async function one(deps2, userId, customer, step, body) {
  const now = deps2.now();
  const before = await readBooks(deps2.db, customer);
  const passes = step === "month_paid" || step === "month_declined";
  const end = before.find((r) => r.kind === "subscription" && r.data.status === "active")?.data.items.data[0].current_period_end;
  if (passes && end) await sendUntil(deps2, userId, customer, end - 1);
  const result = happen(before, customer, step, typeof body.target === "string" ? body.target : void 0, now);
  if (!result) throw new Refused(409, "not_now", "That can't happen in the current state. Reload the page to see what changed.");
  if (!await commit(deps2.db, result.rows)) throw new Refused(409, "changed", "Something else changed at the same moment. Try again.");
  if (passes && end) await movePast(deps2, userId, end - now);
  const messages = [];
  for (const m of result.messages) {
    const payload = JSON.stringify(m);
    const answer = body.lose ? null : await Stripe3.webhooks.generateTestHeaderStringAsync({ payload, secret: deps2.env.webhookSecret }).then((signature) => deps2.simulated.deliver(payload, signature)).catch(() => 0);
    messages.push({ type: m.type, answer });
  }
  if (!body.lose) await syncAccount(deps2, userId, customer, "person").then(() => sendDue(deps2, userId));
  return messages;
}

// functions-src/entries/simulated-stripe.ts
serve(handleSimulated);
