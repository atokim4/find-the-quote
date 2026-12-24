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
    const [subs, invoices, payments] = await Promise.all([
      stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
      stripe.invoices.list({ customer, status: "paid", limit: 100, expand: ["data.payments"] }),
      stripe.paymentIntents.list({ customer, limit: 100, expand: ["data.latest_charge"] })
    ]);
    const charges = new Map(payments.data.map((p) => [p.id, p.latest_charge]));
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
        cancels_at: s.cancel_at ?? (s.cancel_at_period_end ? Math.max(...s.items.data.map((i) => i.current_period_end)) : null)
      })),
      invoices: invoices.data.filter((i) => i.amount_paid > 0).map((i) => {
        const intents = (i.payments?.data ?? []).map((p) => idOf(p.payment.payment_intent)).filter((id) => id !== null);
        const paidWith = intents.map((id) => charges.get(id)).filter((c) => !!c);
        return {
          id: i.id,
          sub: idOf(i.parent?.subscription_details?.subscription),
          created: i.created,
          period_end: Math.max(...i.lines.data.map((l) => l.period.end)),
          paid: i.amount_paid,
          refunded: intents.every((id) => charges.has(id)) ? paidWith.reduce((sum, c) => sum + c.amount_refunded, 0) : null,
          disputed: paidWith.some((c) => c.disputed)
        };
      }),
      topups: payments.data.filter((p) => p.status === "succeeded" && p.metadata.kind === "topup").map((p) => {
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
    if (result.state === "gone" || result.closing) await stopAllPayments(deps2.stripe, customer);
    return result;
  }
  throw new Error("the account kept changing while we read Stripe");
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
