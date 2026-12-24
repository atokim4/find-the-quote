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
var missing = (e) => e?.code === "resource_missing";
var STILL_LIVE = /* @__PURE__ */ new Set(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"]);
async function onlyIfDeleted(stripe, customer, error) {
  if (!missing(error)) throw error;
  if (customer.startsWith("cus_sim_")) return;
  const found = await stripe.customers.retrieve(customer).catch(() => null);
  if (!found?.deleted) throw new Error("this Stripe key does not know the customer");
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

// functions-src/lib/deletion.ts
async function continueDeletion(deps2, job) {
  const save = async (values) => {
    const { error } = await deps2.db.from("deletions").update(values).eq("user_id", job.user_id);
    if (error) throw new Error(error.message);
  };
  try {
    if (job.step === "cancel_subscription") {
      if (job.stripe_customer_id) await stopAllPayments(deps2.stripe, job.stripe_customer_id);
      await save({ step: job.step = "delete_data" });
    }
    if (job.step === "delete_data") {
      await rpc(deps2.db, "delete_account_data", { p_user: job.user_id });
      job.step = "delete_login";
    }
    if (job.step === "delete_login") {
      const { error } = await deps2.db.auth.admin.deleteUser(job.user_id);
      if (error && error.status !== 404) throw new Error(error.message);
      await save({ step: "done", finished_at: (/* @__PURE__ */ new Date()).toISOString(), last_error: null });
    }
  } catch (error) {
    await save({ attempts: job.attempts + 1, last_error: (error instanceof Error ? error.message : "unknown").slice(0, 300) }).catch(() => {
    });
    throw error;
  }
}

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

// functions-src/account.ts
var handleAccount = (req, deps2) => forPerson(req, deps2, async (userId, body) => {
  if (body.action !== "delete" || body.confirm !== "delete my account") throw new Refused(400, "bad_action", "Type “delete my account” to confirm.");
  const job = await rpc(deps2.db, "start_deletion", { p_user: userId });
  if (!job?.user_id) throw new Refused(404, "not_found", "This account is already gone.");
  try {
    await continueDeletion(deps2, job);
    return { state: "deleted" };
  } catch {
    return { state: "in_progress" };
  }
});

// functions-src/entries/account.ts
serve(handleAccount);
