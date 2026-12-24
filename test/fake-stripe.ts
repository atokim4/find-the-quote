// A small Stripe that keeps its own books, for the fault runs. The real `stripe` package talks to it through its
// normal HTTP layer, so the app code under test is the code that is deployed. It is NOT Stripe: see STRIPE-REAL-RUN.md
// for what the same code did against Stripe's own sandbox.
import Stripe from "stripe";

type Row = Record<string, any>;
export interface Sent {
  id: string;
  type: string;
  created: number;
  data: { object: Row };
}
const PRICE = { pro: 900, topup: 500 };
const list = (data: Row[]) => ({ object: "list", data, has_more: false });

export class FakeStripe {
  customers = new Map<string, Row>();
  subs = new Map<string, Row>();
  invoices = new Map<string, Row>();
  intents = new Map<string, Row>();
  sessions = new Map<string, Row>();
  outbox: Sent[] = [];
  requests = 0;
  /** Called before every request; throw or wait here to imitate outages and slow answers. */
  before: (path: string, method: string) => Promise<void> = async () => {};
  /** Called after the answer was computed and before it is delivered. */
  after: (path: string, method: string) => Promise<void> = async () => {};
  clock = 1_800_000_000;
  #n = 0;
  #replies = new Map<string, string>();
  #tag: string;

  constructor(tag: string) {
    this.#tag = tag;
  }

  client() {
    return new Stripe("sk_test_fake", { maxNetworkRetries: 0, httpClient: Stripe.createFetchHttpClient(((url: string, init: RequestInit) => this.#serve(String(url), init)) as typeof fetch) });
  }
  #id = (p: string) => `${p}_${this.#tag}${++this.#n}`;
  #now = () => ++this.clock;
  #emit(type: string, object: Row) {
    this.outbox.push({ id: this.#id("evt"), type, created: this.clock, data: { object: structuredClone(object) } });
  }

  // ---- what happens on Stripe's side ----
  #charge(customer: string, amount: number, metadata: Row, paid: boolean) {
    const id = this.#id("pi");
    const intent = { id, object: "payment_intent", customer, metadata, status: paid ? "succeeded" : "requires_payment_method", amount_received: paid ? amount : 0,
      latest_charge: { id: this.#id("ch"), object: "charge", customer, payment_intent: id, amount, amount_refunded: 0, disputed: false, paid } };
    this.intents.set(id, intent);
    return intent;
  }
  #invoice(sub: Row, reason: string, paid: boolean) {
    const intent = this.#charge(sub.customer, PRICE.pro, {}, paid);
    const invoice = { id: this.#id("in"), object: "invoice", customer: sub.customer, created: this.#now(), billing_reason: reason, status: paid ? "paid" : "open", amount_paid: paid ? PRICE.pro : 0,
      parent: { subscription_details: { subscription: sub.id } }, lines: list([{ period: { start: sub.period_start, end: sub.items.data[0].current_period_end } }]),
      payments: list([{ payment: { type: "payment_intent", payment_intent: intent.id } }]) };
    this.invoices.set(invoice.id, invoice);
    this.#emit(paid ? "invoice.paid" : "invoice.payment_failed", invoice);
    return invoice;
  }
  payCheckout(id: string) {
    const s = this.sessions.get(id)!;
    if (s.status !== "open") return false;
    s.status = "complete";
    s.payment_status = "paid";
    if (s.mode === "subscription") {
      const start = this.#now();
      const sub = { id: this.#id("sub"), object: "subscription", customer: s.customer, status: "active", created: start, period_start: start, cancel_at: null, cancel_at_period_end: false,
        items: list([{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }]) };
      this.subs.set(sub.id, sub);
      this.#emit("customer.subscription.created", sub);
      this.#invoice(sub, "subscription_create", true);
    } else this.#charge(s.customer, PRICE.topup, s.metadata_for_intent, true);
    this.#emit("checkout.session.completed", s);
    return true;
  }
  buyTopup(customer: string) {
    this.#charge(customer, PRICE.topup, { kind: "topup", credits: "200" }, true);
  }
  renew(sub: Row, paid: boolean) {
    sub.period_start = sub.items.data[0].current_period_end;
    sub.items.data[0].current_period_end += 30 * 86400;
    sub.status = paid ? "active" : "past_due";
    this.#emit("customer.subscription.updated", sub);
    this.#invoice(sub, "subscription_cycle", paid);
  }
  recover(sub: Row) {
    const open = [...this.invoices.values()].reverse().find((i) => i.parent.subscription_details.subscription === sub.id && i.status === "open");
    if (!open) return;
    const intent = this.intents.get(open.payments.data[0].payment.payment_intent)!;
    Object.assign(intent, { status: "succeeded", amount_received: PRICE.pro });
    Object.assign(open, { status: "paid", amount_paid: PRICE.pro });
    sub.status = "active";
    this.#emit("invoice.paid", open);
    this.#emit("customer.subscription.updated", sub);
  }
  cancelAtEnd(sub: Row, on: boolean) {
    sub.cancel_at_period_end = on;
    sub.cancel_at = on ? sub.items.data[0].current_period_end : null;
    this.#emit("customer.subscription.updated", sub);
  }
  deleteCustomer(id: string) {
    for (const s of this.subs.values()) if (s.customer === id && s.status !== "canceled") this.cancelNow(s);
    this.customers.set(id, { id, object: "customer", deleted: true });
    this.outbox.push({ id: this.#id("evt"), type: "customer.deleted", created: this.clock, data: { object: { id, object: "customer" } } });
  }
  cancelNow(sub: Row) {
    sub.status = "canceled";
    this.#emit("customer.subscription.deleted", sub);
  }
  refund(intent: Row, amount: number) {
    const c = intent.latest_charge;
    c.amount_refunded = Math.min(c.amount, c.amount_refunded + amount);
    this.#emit("charge.refunded", c);
  }

  // ---- the HTTP side ----
  async #serve(url: string, init: RequestInit): Promise<Response> {
    this.requests++;
    const u = new URL(url);
    const method = init.method ?? "GET";
    const path = u.pathname.replace("/v1/", "");
    await this.before(path, method);
    const form = new URLSearchParams(String(init.body ?? ""));
    const key = new Headers(init.headers).get("idempotency-key");
    const remembered = method === "POST" && key ? this.#replies.get(key) : undefined;
    const [status, body] = remembered ? [200, remembered] : this.#route(method, path, u.searchParams, form);
    if (method === "POST" && key && status === 200) this.#replies.set(key, body);
    await this.after(path, method);
    return new Response(body, { status, headers: { "content-type": "application/json", "request-id": "req_fake" } });
  }
  #route(method: string, path: string, q: URLSearchParams, form: URLSearchParams): [number, string] {
    const ok = (x: Row): [number, string] => [200, JSON.stringify(x)];
    const [what, a, b, c] = path.split("/");
    const gone = (): [number, string] => [404, JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such customer" } })];
    const asked = q.get("customer");
    if (method === "GET" && asked && (!this.customers.has(asked) || this.customers.get(asked)!.deleted)) return gone();
    const mine = (m: Map<string, Row>) => [...m.values()].filter((x) => x.customer === q.get("customer")).reverse();
    if (method === "POST" && what === "customers") {
      const row = { id: this.#id("cus"), object: "customer", email: form.get("email"), metadata: { user_id: form.get("metadata[user_id]") } };
      this.customers.set(row.id, row);
      return ok(row);
    }
    if (method === "GET" && what === "customers" && this.customers.has(a!)) return ok(this.customers.get(a!)!);
    if (method === "GET" && what === "subscriptions") return ok(list(mine(this.subs)));
    if (method === "GET" && what === "invoices") return ok(list(mine(this.invoices).filter((i) => i.status === q.get("status"))));
    if (method === "GET" && what === "payment_intents") return ok(a ? this.intents.get(a)! : list(mine(this.intents).slice(0, 100)));
    if (method === "DELETE" && what === "subscriptions" && this.subs.has(a!) && this.subs.get(a!)!.status !== "canceled") {
      this.cancelNow(this.subs.get(a!)!);
      return ok(this.subs.get(a!)!);
    }
    if (what === "checkout" && method === "GET" && b) return ok(this.sessions.get(b)!);
    if (what === "checkout" && method === "GET") return ok(list(mine(this.sessions).filter((s) => !q.get("status") || s.status === q.get("status"))));
    if (what === "checkout" && c === "expire" && this.sessions.get(b!)!.status !== "open")
      return [400, JSON.stringify({ error: { type: "invalid_request_error", message: "Only open sessions can be expired" } })];
    if (what === "checkout" && c === "expire") {
      this.sessions.get(b!)!.status = "expired";
      return ok(this.sessions.get(b!)!);
    }
    if (what === "checkout" && method === "POST") {
      const id = this.#id("cs");
      const row = { id, object: "checkout.session", mode: form.get("mode"), customer: form.get("customer"), status: "open", payment_status: "unpaid", url: `https://checkout.invalid/${id}`,
        metadata_for_intent: { kind: form.get("payment_intent_data[metadata][kind]"), credits: form.get("payment_intent_data[metadata][credits]") } };
      this.sessions.set(id, row);
      return ok(row);
    }
    return [404, JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing", message: `No such thing: ${method} ${path}` } })];
  }
}

export const signed = (event: Sent, secret: string) => {
  const payload = JSON.stringify({ object: "event", api_version: "2026-12-16.endive", ...event });
  return { payload, signature: Stripe.webhooks.generateTestHeaderString({ payload, secret }) };
};
