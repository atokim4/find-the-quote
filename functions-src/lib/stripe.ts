import type Stripe from "stripe";

export interface Seen {
  subs: {
    id: string; status: string; created: number; period_end: number | null; cancels_at: number | null;
    // from here on: what the notices need
    start: number; period_start: number | null; anchor: number; trial_start: number | null; trial_end: number | null;
    asked: number | null; ended_at: number | null; why: string | null; // when the person cancelled, when it was over, Stripe's reason
    price: number; currency: string; unit: "day" | "week" | "month" | "year"; count: number;
  }[];
  invoices: {
    id: string; sub: string | null; created: number; period_end: number; paid: number; refunded: number | null; disputed: boolean;
    starts: number | null; reason: string | null; intent: string | null;
  }[];
  topups: { id: string; credits: number; paid: number; refunded: number; disputed: boolean }[];
}

const idOf = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? null));
const missing = (e: unknown) => (e as { code?: string })?.code === "resource_missing";
const STILL_LIVE = new Set(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"]);

/**
 * "No such customer" has two very different causes. Deleted in Stripe: there is nothing left to charge.
 * Unknown to this key (wrong account, expired sandbox): we know nothing, so nobody may be locked or deleted because of it.
 * Made by our simulation, while a real key is set now: no real money was ever involved, so there is nothing to charge either.
 */
async function onlyIfDeleted(stripe: Stripe, customer: string, error: unknown): Promise<void> {
  if (!missing(error)) throw error;
  if (customer.startsWith("cus_sim_")) return;
  const found = await stripe.customers.retrieve(customer).catch(() => null);
  if (!found?.deleted) throw new Error("this Stripe key does not know the customer");
}

/** Reads what this customer has and paid, in three requests. Nothing here comes from a webhook body. */
export async function readStripe(stripe: Stripe, customer: string): Promise<Seen> {
  try {
    const [subs, invoices, payments] = await Promise.all([
      stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
      stripe.invoices.list({ customer, status: "paid", limit: 100, expand: ["data.payments"] }),
      stripe.paymentIntents.list({ customer, limit: 100, expand: ["data.latest_charge"] }),
    ]);
    const charges = new Map(payments.data.map((p) => [p.id, p.latest_charge as Stripe.Charge | null]));
    // The list ends after 100 payments. The newest invoice decides about the plan, so its payment is looked up by itself.
    for (const p of invoices.data[0]?.payments?.data ?? []) {
      const id = idOf(p.payment.payment_intent);
      if (id && !charges.has(id)) charges.set(id, (await stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] })).latest_charge as Stripe.Charge | null);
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
        unit: (s.items.data[0]?.price.recurring?.interval ?? "month") as Seen["subs"][number]["unit"],
        count: s.items.data[0]?.price.recurring?.interval_count ?? 1,
      })),
      invoices: invoices.data
        .filter((i) => i.amount_paid > 0)
        .map((i) => {
          const intents = (i.payments?.data ?? []).map((p) => idOf(p.payment.payment_intent)).filter((id) => id !== null);
          const period = i.lines.data.reduce((a, l) => (l.period.end > a.end ? l.period : a), { start: 0, end: 0 });
          const paidWith = intents.map((id) => charges.get(id)).filter((c) => !!c);
          return {
            id: i.id!,
            sub: idOf(i.parent?.subscription_details?.subscription),
            created: i.created,
            period_end: period.end,
            starts: period.start || null,
            reason: i.billing_reason,
            intent: intents[0] ?? null,
            paid: i.amount_paid,
            refunded: intents.every((id) => charges.has(id)) ? paidWith.reduce((sum, c) => sum + c.amount_refunded, 0) : null,
            disputed: paidWith.some((c) => c.disputed),
          };
        }),
      topups: payments.data
        .filter((p) => p.status === "succeeded" && p.metadata.kind === "topup")
        .map((p) => {
          const charge = p.latest_charge as Stripe.Charge | null;
          return { id: p.id, credits: Number(p.metadata.credits), paid: p.amount_received, refunded: charge?.amount_refunded ?? 0, disputed: charge?.disputed ?? false };
        }),
    };
  } catch (error) {
    await onlyIfDeleted(stripe, customer, error);
    return { subs: [], invoices: [], topups: [] };
  }
}

/** Closes open checkouts first, so nobody can pay while the subscriptions are being cancelled. */
export async function stopAllPayments(stripe: Stripe, customer: string): Promise<void> {
  try {
    const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
    for (const s of open.data) {
      await stripe.checkout.sessions.expire(s.id).catch(async (error) => {
        if ((await stripe.checkout.sessions.retrieve(s.id)).status === "open") throw error; // otherwise somebody else was faster
      });
    }
    const subs = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    for (const s of subs.data) {
      if (!STILL_LIVE.has(s.status)) continue;
      await stripe.subscriptions.cancel(s.id).catch((error) => {
        if (!missing(error)) throw error; // we listed it a moment ago, so "not found" means it was just cancelled elsewhere
      });
    }
  } catch (error) {
    await onlyIfDeleted(stripe, customer, error);
  }
}

/** Test keys start with sk_test_ or rk_test_, the temporary ones from the Stripe CLI with rkcs_test_. Live keys never match. */
export const isTestKey = (key: string) => /^[a-z]+_test_/.test(key);
