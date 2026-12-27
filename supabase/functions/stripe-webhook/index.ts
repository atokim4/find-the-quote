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
var LONG = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" });
var TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });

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
var json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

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

// functions-src/webhook.ts
var EVENTS = /* @__PURE__ */ new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created"
]);
async function ownerOf(deps2, customer) {
  const known = await deps2.db.from("accounts").select("user_id").eq("stripe_customer_id", customer).maybeSingle();
  if (known.error) throw new Error(known.error.message);
  if (known.data) return known.data.user_id;
  const closed = await deps2.db.from("deletions").select("user_id").eq("stripe_customer_id", customer).maybeSingle();
  if (closed.error) throw new Error(closed.error.message);
  if (closed.data) return closed.data.user_id;
  const found = await deps2.stripe.customers.retrieve(customer);
  const userId = found.deleted ? void 0 : found.metadata.user_id;
  if (!userId) return null;
  const linked = await rpc(deps2.db, "link_customer", { p_user: userId, p_customer: customer });
  return linked === customer ? userId : null;
}
async function handleWebhook(req, deps2) {
  const signature = req.headers.get("stripe-signature");
  if (!signature) return json({ error: "Missing signature" }, 400);
  let event;
  try {
    event = await deps2.stripe.webhooks.constructEventAsync(await req.text(), signature, deps2.env.webhookSecret);
  } catch {
    return json({ error: "Invalid signature" }, 400);
  }
  if (!EVENTS.has(event.type)) return json({ received: true, ignored: event.type });
  const object = event.data.object;
  let customer = typeof object.customer === "string" ? object.customer : object.customer?.id ?? null;
  if (event.type === "customer.deleted") customer = object.id;
  let claimed = false;
  try {
    if (event.type === "charge.dispute.created") {
      const charge = event.data.object.charge;
      const read = await deps2.stripe.charges.retrieve(typeof charge === "string" ? charge : charge.id);
      customer = typeof read.customer === "string" ? read.customer : read.customer?.id ?? null;
    }
    if (!customer) return json({ received: true, ignored: "no customer" });
    const claim = await rpc(deps2.db, "claim_event", { p_id: event.id, p_type: event.type, p_customer: customer });
    if (claim === "done") return json({ received: true, duplicate: true });
    if (claim === "busy") return json({ error: "Still working on this event" }, 409);
    claimed = true;
    const userId = await ownerOf(deps2, customer);
    if (userId) await syncAccount(deps2, userId, customer, "webhook", event.type);
    await rpc(deps2.db, "finish_event", { p_id: event.id, p_status: "done", p_note: userId ? null : "not our customer" });
    return json({ received: true });
  } catch (error) {
    const note = error instanceof Error ? error.message : "unknown error";
    console.error(`webhook ${event.type}: ${note}`);
    if (claimed) await rpc(deps2.db, "finish_event", { p_id: event.id, p_status: "failed", p_note: note }).catch(() => {
    });
    return json({ error: "Could not handle this event yet" }, 500);
  }
}

// functions-src/entries/stripe-webhook.ts
serve(handleWebhook);
