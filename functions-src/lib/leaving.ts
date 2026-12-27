// The two ways out. "Cancel" stops the next payment and keeps what was paid for (4.5). "Cancel and get a refund" is the
// cooling-off right: over at once, money back (6 and 7).
import { Refused } from "./http.ts";
import { coolingOffNow, type Facts, unpaid } from "./notices.ts";
import { sendDue } from "./outbox.ts";
import { readStripe, type Seen } from "./stripe.ts";
import { syncAccount } from "./sync.ts";
import { type Deps, rpc } from "./types.ts";
import { londonDay, refundFor } from "./uk-rules.ts";

interface Refund {
  invoice: string;
  intent: string;
  amount: number;
  before: number; // refunded on this payment earlier, for another reason
}
export interface Leaving {
  subscription_id: string;
  user_id: string;
  refunds: Refund[];
  /** The cooling-off period began here. Anything paid for the time since then goes back. */
  since: string;
}

async function look(deps: Deps, userId: string, customer: string): Promise<Seen> {
  const { seen } = await syncAccount(deps, userId, customer, "person");
  if (!seen) throw new Refused(403, "closing", "This account is closed.");
  return seen;
}
/** Tells the person at once. If that fails now, the timer does it within minutes. */
const tell = (deps: Deps, userId: string) => sendDue(deps, userId).catch((e) => console.error("notice:", e instanceof Error ? e.message : "unknown"));

const unlessGone = (e: unknown) => {
  if ((e as { code?: string }).code !== "resource_missing") throw e; // cancelled already
};

const running = (seen: Seen) => seen.subs.find((s) => ["active", "trialing", "past_due", "unpaid", "paused"].includes(s.status) && s.ended_at === null);

export async function setRenewal(deps: Deps, userId: string, customer: string, renews: boolean): Promise<void> {
  const sub = running(await look(deps, userId, customer));
  if (!sub) throw new Refused(409, "no_subscription", "There is no running subscription.");
  // Pressing twice changes nothing: a second request would only move the time of the cancellation.
  if ((sub.cancels_at === null) !== renews) {
    // The card was declined, so there is no paid time to keep, and Stripe would go on trying the card. Ending it now stops that.
    if (!renews && unpaid(sub)) await deps.stripe.subscriptions.cancel(sub.id).catch(unlessGone);
    else await deps.stripe.subscriptions.update(sub.id, { cancel_at_period_end: !renews });
  }
  await look(deps, userId, customer);
  await tell(deps, userId);
}

/** What a cooling-off cancellation would give back right now. Null when there is no cooling-off period at the moment. */
export async function coolingOffOffer(deps: Deps, userId: string, seen: Seen) {
  const letters = await deps.db.from("notices").select("about, sent_at, facts").eq("user_id", userId).eq("kind", "cooling_off").eq("status", "sent");
  if (letters.error) throw new Error(letters.error.message);
  const sent = letters.data.map((n) => ({ about: n.about as string, sent_at: Date.parse(n.sent_at) / 1000, kept: (n.facts as Facts).kept }));
  const now = deps.now();
  const found = coolingOffNow(seen, now, deps.env.noticeRulesFrom, sent);
  if (!found) return null;
  const { sub, window } = found;
  // Box 2: a share for used days may be kept only after a cooling-off notice was given. In the first 14 days it would need the
  // person's express consent before the service began. This app doesn't ask for that, so there it gives everything back.
  // How much is kept is what that notice said, whatever the setting says today.
  const notice = window.which === "renewal" ? sent.find((n) => n.about === londonDay(window.from * 1000)) : undefined;
  const refunds = seen.invoices
    .filter((i) => i.sub === sub.id && i.starts !== null && i.starts >= window.from - 3600 && i.intent && i.refunded !== null)
    .map((i): Refund => {
      const due = refundFor(i.paid, londonDay(i.starts! * 1000), londonDay(i.period_end * 1000), londonDay(now * 1000), notice?.kept !== "used_days");
      return { invoice: i.id, intent: i.intent!, amount: Math.max(0, Math.min(due, i.paid - i.refunded!)), before: i.refunded! };
    });
  return { sub, window, refunds, total: refunds.reduce((sum, r) => sum + r.amount, 0) };
}

export async function coolOff(deps: Deps, userId: string, customer: string): Promise<{ refunded: number; currency: string }> {
  const offer = await coolingOffOffer(deps, userId, await look(deps, userId, customer));
  if (!offer) throw new Refused(409, "no_cooling_off", "There is no cooling-off period right now. You can still cancel, and nothing more will be taken.");
  // Written down first. From here on the timer finishes the job if we don't.
  const job = await rpc<Leaving>(deps.db, "start_leaving", { p_user: userId, p_sub: offer.sub.id, p_refunds: offer.refunds, p_since: offer.window.from, p_now: deps.now() });
  await finishLeaving(deps, job);
  await look(deps, userId, customer);
  await tell(deps, userId);
  return { refunded: job.refunds.reduce((sum, r) => sum + r.amount, 0), currency: offer.sub.currency };
}

/** If Stripe couldn't be reached at once, the subscription went on and may have been charged. That payment goes back in full. */
async function paidMeanwhile(deps: Deps, job: Leaving): Promise<Refund[]> {
  const { data, error } = await deps.db.from("accounts").select("stripe_customer_id").eq("user_id", job.user_id).single();
  if (error) throw new Error(error.message);
  const known = new Set(job.refunds.map((r) => r.invoice)), since = Date.parse(job.since) / 1000 - 3600;
  return (await readStripe(deps.stripe, data.stripe_customer_id)).invoices
    .filter((i) => i.sub === job.subscription_id && !known.has(i.id) && i.starts !== null && i.starts >= since && i.intent && i.refunded !== null)
    .map((i) => ({ invoice: i.id, intent: i.intent!, amount: i.paid - i.refunded!, before: i.refunded! }));
}

export async function finishOpenLeavings(deps: Deps, userId: string): Promise<void> {
  const { data, error } = await deps.db.from("leavings").select("subscription_id, user_id, refunds, since").eq("user_id", userId).is("done_at", null);
  if (error) throw new Error(error.message);
  for (const job of data) await finishLeaving(deps, job as Leaving);
}

/** Cancels, then refunds. Every step can run again: a payment that already carries this refund is left alone. */
export async function finishLeaving(deps: Deps, job: Leaving): Promise<void> {
  await deps.stripe.subscriptions.cancel(job.subscription_id).catch(unlessGone);
  for (const r of [...job.refunds, ...(await paidMeanwhile(deps, job))]) {
    if (r.amount <= 0) continue;
    const { latest_charge } = await deps.stripe.paymentIntents.retrieve(r.intent, { expand: ["latest_charge"] });
    if (!latest_charge || typeof latest_charge === "string") throw new Error("Stripe did not show the payment to refund");
    if (latest_charge.amount_refunded >= r.before + r.amount) continue;
    // Somebody may have refunded a part by hand meanwhile. Stripe refuses to give back more than what is left.
    const amount = Math.min(r.amount, latest_charge.amount - latest_charge.amount_refunded);
    await deps.stripe.refunds.create({ payment_intent: r.intent, amount }, { idempotencyKey: `cooling-off:${job.subscription_id}:${r.invoice}:${amount}` });
  }
  await rpc(deps.db, "finish_leaving", { p_sub: job.subscription_id, p_now: deps.now() });
}
