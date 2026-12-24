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
var json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
var sameSecret = async (a, b) => {
  const digest = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return a.length > 0 && x.every((v, i) => v === y[i]);
};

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

// functions-src/sweep.ts
var ACCOUNTS_PER_RUN = 25;
async function handleSweep(req, deps2) {
  if (!await sameSecret(req.headers.get("x-sweep-secret") ?? "", deps2.env.sweepSecret)) return json({ error: "Not allowed" }, 401);
  const report = { credits_returned: 0, demos_closed: 0, deletions_finished: 0, checked: 0, repaired: 0, failed: 0 };
  report.credits_returned = await rpc(deps2.db, "return_lost_holds");
  report.demos_closed = await rpc(deps2.db, "close_old_demos");
  await rpc(deps2.db, "tidy_up");
  const jobs = await deps2.db.from("deletions").select("user_id, stripe_customer_id, step, attempts").neq("step", "done").order("attempts").order("started_at").limit(25);
  if (jobs.error) throw new Error(jobs.error.message);
  for (const job of jobs.data) {
    try {
      await continueDeletion(deps2, job);
      report.deletions_finished++;
    } catch {
      report.failed++;
    }
  }
  const settings = await deps2.db.from("settings").select("recheck_minutes").single();
  if (settings.error) throw new Error(settings.error.message);
  const before = new Date(Date.now() - settings.data.recheck_minutes * 6e4).toISOString();
  const accounts = await deps2.db.from("accounts").select("user_id, stripe_customer_id").not("stripe_customer_id", "is", null).eq("closing", false).or(`checked_at.is.null,checked_at.lt."${before}"`).order("checked_at", { ascending: true, nullsFirst: true }).limit(ACCOUNTS_PER_RUN);
  if (accounts.error) throw new Error(accounts.error.message);
  const marked = await deps2.db.from("accounts").update({ checked_at: (/* @__PURE__ */ new Date()).toISOString() }).in("user_id", accounts.data.map((a) => a.user_id));
  if (marked.error) throw new Error(marked.error.message);
  for (const a of accounts.data) {
    try {
      const result = await syncAccount(deps2, a.user_id, a.stripe_customer_id, "sweep");
      report.checked++;
      if (result.changed) report.repaired++;
    } catch (error) {
      report.failed++;
      console.error("sweep:", error instanceof Error ? error.message : "unknown");
    }
  }
  return json(report, report.failed ? 207 : 200);
}

// functions-src/entries/sweep.ts
serve(handleSweep);
