// A stand-in for Stripe, for the public demo when no Stripe test key is set. It keeps its books in our database and answers
// the few requests this app makes, through the real `stripe` package. The rest of the app can't tell the difference and has
// no special case for it. It is not Stripe: what the same code did against Stripe's own sandbox is written down separately.
import type { SupabaseClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import { rpc } from "./types.ts";

export type Kind = "customer" | "subscription" | "invoice" | "payment_intent" | "session";
// deno-lint-ignore no-explicit-any
type Data = Record<string, any>;
export interface Row {
  id: string;
  kind: Kind;
  customer: string;
  version: number;
  data: Data;
}
export interface Message {
  id: string;
  object: "event";
  type: string;
  created: number;
  data: { object: Data };
}

export const PRICE = { subscription: 900, payment: 500 };
export const MONTH = 30 * 86_400; // the plan is monthly; here a month that passes is always 30 days long
const LISTED: Record<string, Kind> = { subscriptions: "subscription", invoices: "invoice", payment_intents: "payment_intent", "checkout/sessions": "session" };
const PREFIX: Record<Kind, string> = { customer: "cus", subscription: "sub", invoice: "in", payment_intent: "pi", session: "cs" };
const random = () => crypto.randomUUID().replaceAll("-", "").slice(0, 24);
const newId = (kind: Kind, tail = random()) => `${PREFIX[kind]}_sim_${tail}`;
const list = (data: Data[]) => ({ object: "list", data, has_more: false });

/** Newest first, like Stripe's lists. */
export async function readBooks(db: SupabaseClient, customer: string): Promise<Row[]> {
  const { data, error } = await db.from("simulated_objects").select("id, kind, customer, version, data").eq("customer", customer).order("seq", { ascending: false }).limit(500);
  if (error) throw new Error(error.message);
  return data as Row[];
}
export const commit = (db: SupabaseClient, rows: Row[]) => rpc<boolean>(db, "simulated_commit", { p_rows: rows });

/** The parts of a subscription that never change here are filled in on the way out, so older books work too. */
const asStripe = ({ kind, data }: Row): Data =>
  kind !== "subscription" ? data : {
    canceled_at: null, ended_at: null, ...data, currency: "usd", start_date: data.created, billing_cycle_anchor: data.items.data[0].current_period_end, trial_start: null, trial_end: null,
    cancellation_details: { reason: data.canceled_at ? "cancellation_requested" : null },
    items: list(data.items.data.map((i: Data) => ({
      ...i, quantity: 1, current_period_start: i.current_period_end - MONTH, price: { unit_amount: PRICE.subscription, recurring: { interval: "month", interval_count: 1 } },
    }))),
  };

export type Step = "pay" | "month_paid" | "month_declined" | "card_replaced" | "cancel_later" | "cancel_undo" | "cancel_now" | "refund_full" | "refund_half";

/**
 * One thing happens at "Stripe". Returns the changed rows and the messages Stripe would send, or null when the step makes
 * no sense right now (paying twice, renewing a cancelled subscription). Pure, so it can be tested without a database.
 */
export function happen(books: Row[], customer: string, step: Step, target: string | undefined, now: number): { rows: Row[]; messages: Message[] } | null {
  const changed = new Map<string, Row>();
  const messages: Message[] = [];
  const touch = (row: Row) => {
    const copy = changed.get(row.id) ?? structuredClone(row);
    changed.set(row.id, copy);
    return copy.data;
  };
  const add = (kind: Kind, make: (id: string) => Data) => {
    const id = newId(kind);
    const data = make(id);
    changed.set(id, { id, kind, customer, version: 0, data });
    return data;
  };
  const tell = (type: string, object: Data) => void messages.push({ id: `evt_sim_${random()}`, object: "event", type, created: now, data: { object: structuredClone(object) } });
  const payment = (amount: number, metadata: Data, paid: boolean) =>
    add("payment_intent", (id) => ({
      id, object: "payment_intent", customer, metadata, status: paid ? "succeeded" : "requires_payment_method", amount_received: paid ? amount : 0,
      latest_charge: { id: `ch_sim_${random()}`, object: "charge", customer, payment_intent: id, amount, amount_refunded: 0, disputed: false, paid },
    }));
  const invoice = (sub: Data, reason: string, paid: boolean) => {
    const intent = payment(PRICE.subscription, {}, paid);
    const made = add("invoice", (id) => ({
      id, object: "invoice", customer, created: now, billing_reason: reason, status: paid ? "paid" : "open", amount_paid: paid ? PRICE.subscription : 0,
      parent: { subscription_details: { subscription: sub.id } },
      lines: list([{ period: { start: now, end: sub.items.data[0].current_period_end } }]),
      payments: list([{ payment: { type: "payment_intent", payment_intent: intent.id } }]),
    }));
    tell(paid ? "invoice.paid" : "invoice.payment_failed", made);
  };
  const live = books.find((r) => r.kind === "subscription" && r.data.status !== "canceled");
  const invoicesOf = (sub: Row) => books.filter((r) => r.kind === "invoice" && r.data.parent.subscription_details.subscription === sub.id);
  const end = (sub: Data) => {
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
        id, object: "subscription", customer, status: "active", created: now, cancel_at: null, cancel_at_period_end: false, items: list([{ current_period_end: now + MONTH }]), canceled_at: null, ended_at: null,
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
      sub.cancel_at = null; // as Stripe does: an immediate end replaces the planned one
      end(sub);
    }
    else if (step === "cancel_later" || step === "cancel_undo") {
      const on = step === "cancel_later";
      if (sub.status !== "active" || sub.cancel_at_period_end === on) return null;
      Object.assign(sub, { cancel_at_period_end: on, cancel_at: on ? item.current_period_end : null, canceled_at: on ? now : null });
      tell("customer.subscription.updated", sub);
    } else if (step === "card_replaced") {
      const open = invoicesOf(live).find((i) => i.data.status === "open");
      if (sub.status !== "past_due" || !open) return null;
      const bill = touch(open);
      const intent = books.find((r) => r.id === bill.payments.data[0].payment.payment_intent)!;
      const paid = touch(intent);
      Object.assign(paid, { status: "succeeded", amount_received: PRICE.subscription });
      paid.latest_charge.paid = true;
      Object.assign(bill, { status: "paid", amount_paid: PRICE.subscription });
      sub.status = "active";
      tell("invoice.paid", bill);
      tell("customer.subscription.updated", sub);
    } else {
      // A month passes: nobody can wait for that, so everything so far moves back until the current period ends now.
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
      }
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

/** The `stripe` client, wired to our books instead of api.stripe.com. */
export function simulatedStripe(db: SupabaseClient, appUrl: string): Stripe {
  const answer = (status: number, body: Data) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_simulated" } });
  const no = (status: number, code: string, message: string) => answer(status, { error: { type: "invalid_request_error", code, message } });
  const get = async (id: string, kind: Kind): Promise<Row | null> => {
    const { data, error } = await db.from("simulated_objects").select("id, kind, customer, version, data").eq("id", id).eq("kind", kind).maybeSingle();
    if (error) throw new Error(error.message);
    return data as Row | null;
  };
  /** The same idempotency key makes the same id, so the second request finds what the first one made. */
  const create = async (kind: Kind, key: string | null, make: (id: string) => { customer: string; data: Data }) => {
    const tail = key ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("") : random();
    const id = newId(kind, tail);
    const row: Row = { id, kind, version: 0, ...make(id) };
    return answer(200, (await commit(db, [row])) ? row.data : (await get(id, kind))!.data);
  };

  const serve = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const path = u.pathname.replace("/v1/", "");
    const form = new URLSearchParams(String(init.body ?? ""));
    const key = new Headers(init.headers).get("idempotency-key");
    const kind = LISTED[path];

    if (method === "GET" && kind) {
      const customer = u.searchParams.get("customer") ?? "";
      if (!(await get(customer, "customer"))) return no(404, "resource_missing", "No such customer");
      const status = u.searchParams.get("status");
      return answer(200, list((await readBooks(db, customer)).filter((r) => r.kind === kind && (!status || status === "all" || r.data.status === status)).slice(0, 100).map(asStripe)));
    }
    if (method === "POST" && path === "customers")
      return create("customer", key, (id) => ({ customer: id, data: { id, object: "customer", metadata: { user_id: form.get("metadata[user_id]") } } }));
    if (method === "POST" && path === "checkout/sessions")
      return create("session", key, (id) => ({
        customer: form.get("customer")!,
        data: {
          id, object: "checkout.session", customer: form.get("customer"), mode: form.get("mode"), status: "open", payment_status: "unpaid", url: `${appUrl}/#/simulated/pay/${id}`,
          intent_metadata: { kind: form.get("payment_intent_data[metadata][kind]"), credits: form.get("payment_intent_data[metadata][credits]") },
        },
      }));
    if (method === "POST" && path === "billing_portal/sessions") return answer(200, { id: `bps_sim_${random()}`, object: "billing_portal.session", url: `${appUrl}/#/simulated/stripe` });

    if (method === "POST" && path === "refunds") {
      const paid = await get(form.get("payment_intent") ?? "", "payment_intent");
      const charge = paid?.data.latest_charge, amount = Number(form.get("amount"));
      if (!paid || !(amount > 0) || charge.amount_refunded + amount > charge.amount) return no(400, "charge_already_refunded", "Refund is larger than what is left");
      charge.amount_refunded += amount;
      return (await commit(db, [paid])) ? answer(200, { id: `re_sim_${random()}`, object: "refund", amount, status: "succeeded" }) : no(409, "lock_timeout", "The object changed at the same moment");
    }

    const one = /^(customers|subscriptions|payment_intents|checkout\/sessions)\/([^/]+)(\/expire)?$/.exec(path);
    const row = one && (await get(one[2]!, one[1] === "customers" ? "customer" : one[1] === "subscriptions" ? "subscription" : one[1] === "payment_intents" ? "payment_intent" : "session"));
    if (!row) return no(404, "resource_missing", `No such object: ${method} ${path}`);
    if (method === "GET") return answer(200, asStripe(row));
    const now = Math.floor(Date.now() / 1000);
    if (method === "DELETE" && row.kind === "subscription") {
      if (row.data.status === "canceled") return no(404, "resource_missing", "No such subscription");
      Object.assign(row.data, { status: "canceled", ended_at: now, canceled_at: row.data.canceled_at ?? now, cancel_at: null });
    } else if (method === "POST" && row.kind === "subscription" && form.has("cancel_at_period_end")) {
      if (row.data.status === "canceled") return no(400, "subscription_canceled", "A canceled subscription can't be changed");
      const on = form.get("cancel_at_period_end") === "true";
      Object.assign(row.data, { cancel_at_period_end: on, cancel_at: on ? row.data.items.data[0].current_period_end : null, canceled_at: on ? now : null });
    } else if (method === "POST" && one![3] && row.kind === "session") {
      if (row.data.status !== "open") return no(400, "session_not_open", "Only open sessions can be expired");
      row.data.status = "expired";
    } else return no(404, "resource_missing", `Not simulated: ${method} ${path}`);
    return (await commit(db, [row])) ? answer(200, asStripe(row)) : no(409, "lock_timeout", "The object changed at the same moment");
  };
  return new Stripe("sk_test_simulated", { maxNetworkRetries: 1, httpClient: Stripe.createFetchHttpClient(serve as typeof fetch) });
}
