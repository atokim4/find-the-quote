// Generated from functions-src/ by `npm run bundle`. Edit there, not here.
// functions-src/lib/deno.ts
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import Stripe2 from "npm:stripe@23.4.0";

// functions-src/lib/simulated-stripe.ts
import Stripe from "npm:stripe@23.4.0";

// functions-src/lib/types.ts
async function rpc(db, name, args = {}) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data;
}

// functions-src/lib/simulated-stripe.ts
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
    sub.status = "canceled";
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
        items: list([{ current_period_end: now + MONTH }])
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
    if (step === "cancel_now") end(sub);
    else if (step === "cancel_later" || step === "cancel_undo") {
      const on = step === "cancel_later";
      if (sub.status !== "active" || sub.cancel_at_period_end === on) return null;
      Object.assign(sub, { cancel_at_period_end: on, cancel_at: on ? item.current_period_end : null });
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
      for (const old of invoicesOf(live)) {
        const bill = touch(old);
        bill.created -= shift;
        for (const line of bill.lines.data) Object.assign(line.period, { start: line.period.start - shift, end: line.period.end - shift });
      }
      item.current_period_end = now;
      if (sub.cancel_at_period_end) end(sub);
      else {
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
      return answer(200, list((await readBooks(db, customer)).filter((r) => r.kind === kind && (!status || status === "all" || r.data.status === status)).slice(0, 100).map((r) => r.data)));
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
    const one = /^(customers|subscriptions|checkout\/sessions)\/([^/]+)(\/expire)?$/.exec(path);
    const row = one && await get(one[2], one[1] === "customers" ? "customer" : one[1] === "subscriptions" ? "subscription" : "session");
    if (!row) return no(404, "resource_missing", `No such object: ${method} ${path}`);
    if (method === "GET") return answer(200, row.data);
    if (method === "DELETE" && row.kind === "subscription") {
      if (row.data.status === "canceled") return no(404, "resource_missing", "No such subscription");
      row.data.status = "canceled";
    } else if (method === "POST" && one[3] && row.kind === "session") {
      if (row.data.status !== "open") return no(400, "session_not_open", "Only open sessions can be expired");
      row.data.status = "expired";
    } else return no(404, "resource_missing", `Not simulated: ${method} ${path}`);
    return await commit(db, [row]) ? answer(200, row.data) : no(409, "lock_timeout", "The object changed at the same moment");
  };
  return new Stripe("sk_test_simulated", { maxNetworkRetries: 1, httpClient: Stripe.createFetchHttpClient(serve2) });
}

// functions-src/lib/stripe.ts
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
    embed: async (text) => (model ??= new Supabase.ai.Session("gte-small")).run(text, { mean_pool: true, normalize: true }),
    env: {
      webhookSecret: need("STRIPE_WEBHOOK_SECRET"),
      sweepSecret: need("SWEEP_SECRET"),
      proPrice: key ? need("STRIPE_PRICE_PRO") : "price_simulated_pro",
      topupPrice: key ? need("STRIPE_PRICE_TOPUP") : "price_simulated_topup",
      appUrl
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

// functions-src/simulated.ts
var STEPS = /* @__PURE__ */ new Set(["pay", "month_paid", "month_declined", "card_replaced", "cancel_later", "cancel_undo", "cancel_now", "refund_full", "refund_half"]);
var ENOUGH = 150;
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
  if (body.action !== "do" || !STEPS.has(body.step)) throw new Refused(400, "bad_action", "Unknown action.");
  if (!customer) throw new Refused(409, "no_billing", "Start with a plan or extra credits on the billing page.");
  if (books.length > ENOUGH) throw new Refused(429, "enough", "That is enough payment history for one demo account. Start a new one to go on.");
  if (!await rpc(deps2.db, "count_step", { p_user: userId })) throw new Refused(429, "enough", "That is enough for one day. More steps open at midnight UTC.");
  const result = happen(books, customer, body.step, typeof body.target === "string" ? body.target : void 0, Math.floor(Date.now() / 1e3));
  if (!result) throw new Refused(409, "not_now", "That can't happen in the current state. Reload the page to see what changed.");
  if (!await commit(deps2.db, result.rows)) throw new Refused(409, "changed", "Something else changed at the same moment. Try again.");
  const messages = [];
  for (const m of result.messages) {
    const payload = JSON.stringify(m);
    const answer = body.lose ? null : await Stripe3.webhooks.generateTestHeaderStringAsync({ payload, secret: deps2.env.webhookSecret }).then((signature) => deps2.simulated.deliver(payload, signature)).catch(() => 0);
    messages.push({ type: m.type, answer });
  }
  return { messages };
});

// functions-src/entries/simulated-stripe.ts
serve(handleSimulated);
