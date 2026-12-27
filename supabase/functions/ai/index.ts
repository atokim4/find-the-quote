// Generated from functions-src/ by `npm run bundle`. Edit there, not here.
// functions-src/lib/deno.ts
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import Stripe2 from "npm:stripe@23.4.0";

// functions-src/lib/uk-rules.ts
var LONDON = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
var RULES_FROM = "2027-01-01";

// functions-src/lib/notices.ts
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

// functions-src/ai.ts
var BATCH = 4;
var UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
var WHY = {
  no_credits: [402, "You have no credits left. Add some, or wait for next month's."],
  daily_limit: [429, "That's today's limit for one person. It opens again at midnight UTC."],
  app_limit: [429, "This demo has used up its AI calls for today. Come back after midnight UTC."],
  closing: [403, "This account is closed."],
  key_reused: [422, "This request key was already used for something else."]
};
var sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function paidCall(deps2, userId, use, work) {
  const held = await rpc(deps2.db, "reserve_credit", { p_user: userId, p_key: use.key, p_kind: use.kind, p_input_hash: await sha256(use.input) });
  if (held.state === "done") return held.result;
  if (held.state === "busy") throw new Refused(409, "busy", "This request is still running. Try again in a moment.");
  if (held.state === "refused") throw new Refused(WHY[held.why][0], held.why, WHY[held.why][1]);
  let finish;
  try {
    finish = await work();
  } catch (error) {
    await rpc(deps2.db, "return_credit", { p_use: held.use_id, p_attempt: held.attempt });
    console.error("AI call failed:", error instanceof Error ? error.message : "unknown");
    throw new Refused(502, "ai_failed", "The AI call failed. Your credit was given back.");
  }
  const result = await finish(held.use_id, held.attempt);
  if (result === null || result === false) throw new Refused(409, "too_slow", "This took too long and your credit was given back. Try again.");
  return result;
}
var handleAi = (req, deps2) => forPerson(req, deps2, async (userId, body) => {
  if (body.action === "search") {
    const { key, query, transcript_id: transcript = null } = body;
    if (typeof key !== "string" || !UUID.test(key)) throw new Refused(400, "bad_key", "Send a request key (a UUID).");
    if (typeof query !== "string" || query.trim().length < 3 || query.length > 300) throw new Refused(400, "bad_query", "Search for 3 to 300 characters.");
    if (transcript !== null && (typeof transcript !== "string" || !UUID.test(transcript))) throw new Refused(400, "bad_transcript", "Unknown transcript.");
    const input = JSON.stringify([query.trim(), transcript]);
    const hits = await paidCall(deps2, userId, { key: `search:${key}`, kind: "search", input }, async () => {
      const vector = await deps2.embed(query.trim());
      return (id, attempt) => rpc(deps2.db, "settle_search", { p_use: id, p_attempt: attempt, p_embedding: JSON.stringify(vector), p_transcript: transcript });
    });
    return { hits };
  }
  if (body.action === "index") {
    const { transcript_id: transcript, batch } = body;
    if (typeof transcript !== "string" || !UUID.test(transcript)) throw new Refused(400, "bad_transcript", "Unknown transcript.");
    if (!Number.isInteger(batch) || batch < 0 || batch > 99) throw new Refused(400, "bad_batch", "Unknown part.");
    const from = batch * BATCH;
    const { data: passages, error } = await deps2.db.from("passages").select("id, body, asked").eq("transcript_id", transcript).eq("user_id", userId).gt("position", from).lte("position", from + BATCH).order("position");
    if (error) throw new Error(error.message);
    if (!passages.length) throw new Refused(404, "not_found", "There is no such part of this transcript.");
    await paidCall(deps2, userId, { key: `index:${transcript}:${batch}`, kind: "index", input: `${transcript}:${batch}` }, async () => {
      const vectors = [];
      for (const p of passages) vectors.push({ id: p.id, embedding: JSON.stringify(await deps2.embed([p.asked, p.body].filter(Boolean).join(" "))) });
      return (id, attempt) => rpc(deps2.db, "settle_index", { p_use: id, p_attempt: attempt, p_vectors: vectors });
    });
    return { indexed: passages.length };
  }
  throw new Refused(400, "bad_action", "Unknown action.");
});

// functions-src/entries/ai.ts
serve(handleAi);
