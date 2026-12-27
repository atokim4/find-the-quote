import { forPerson, Refused } from "./lib/http.ts";
import { coolingOffOffer, coolOff, setRenewal } from "./lib/leaving.ts";
import { stopAllPayments } from "./lib/stripe.ts";
import { syncAccount } from "./lib/sync.ts";
import { type Deps, rpc } from "./lib/types.ts";

/** One Stripe customer per person, also when two tabs ask at the same moment. */
async function customerFor(deps: Deps, userId: string, email: string | undefined, known: string | null): Promise<string> {
  if (known) return known;
  const made = await deps.stripe.customers.create({ email, metadata: { user_id: userId } }, { idempotencyKey: `customer:${userId}` });
  const linked = await rpc<string | null>(deps.db, "link_customer", { p_user: userId, p_customer: made.id });
  if (!linked) throw new Refused(403, "closing", "This account is closed.");
  return linked;
}

export const handleBilling = (req: Request, deps: Deps) =>
  forPerson(req, deps, async (userId, body, email) => {
    const { data: account, error } = await deps.db.from("accounts").select("stripe_customer_id, closing").eq("user_id", userId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!account || account.closing) throw new Refused(403, "closing", "This account is closed.");
    const back = `${deps.env.appUrl}/#/billing`;

    if (body.action === "portal") {
      if (!account.stripe_customer_id) throw new Refused(409, "no_billing", "There is nothing to manage yet.");
      return { url: (await deps.stripe.billingPortal.sessions.create({ customer: account.stripe_customer_id, return_url: back })).url };
    }
    if (body.action === "refresh") {
      if (!account.stripe_customer_id) return { plan: "free" };
      return { plan: (await syncAccount(deps, userId, account.stripe_customer_id, "person")).plan };
    }
    if (body.action === "cancel" || body.action === "keep" || body.action === "leaving" || body.action === "cool_off") {
      const known = account.stripe_customer_id as string | null;
      if (!known) throw new Refused(409, "no_subscription", "There is no running subscription.");
      if (body.action === "cool_off") return coolOff(deps, userId, known);
      if (body.action !== "leaving") {
        await setRenewal(deps, userId, known, body.action === "keep");
        return { done: true };
      }
      const { seen } = await syncAccount(deps, userId, known, "person");
      const offer = seen && (await coolingOffOffer(deps, userId, seen));
      return { cooling_off: offer ? { which: offer.window.which, last: offer.window.last, refund: offer.total, currency: offer.sub.currency } : null };
    }
    if (body.action !== "subscribe" && body.action !== "topup") throw new Refused(400, "bad_action", "Unknown action.");

    const customer = await customerFor(deps, userId, email, account.stripe_customer_id);
    const mode = body.action === "subscribe" ? "subscription" : "payment";
    // Two tabs get the same checkout page, so nobody can pay twice for one plan. Listed BEFORE Stripe is asked about the plan:
    // a page paid in between shows up there, and one paid later is the same page this tab gets.
    const recent = (await deps.stripe.checkout.sessions.list({ customer, limit: 100 })).data.filter((s) => s.mode === mode);
    if (mode === "subscription") {
      // Ask Stripe, not our copy: the message about an earlier payment may still be on its way.
      await syncAccount(deps, userId, customer, "person");
      const { data: now, error: readError } = await deps.db.from("accounts").select("subscription_status").eq("user_id", userId).single();
      if (readError) throw new Error(readError.message);
      if (["active", "trialing", "past_due", "unpaid", "paused"].includes(now.subscription_status ?? "")) {
        throw new Refused(409, "already_subscribed", "You already have a subscription. Use “Manage billing” to change it.");
      }
    }
    if (recent[0]?.status === "open" && recent[0].url) return { url: recent[0].url };
    const credits = await deps.db.from("settings").select("topup_credits").single();
    if (credits.error) throw new Error(credits.error.message);
    const session = await deps.stripe.checkout.sessions.create(
      {
        mode,
        customer,
        client_reference_id: userId,
        line_items: [{ price: mode === "subscription" ? deps.env.proPrice : deps.env.topupPrice, quantity: 1 }],
        ...(mode === "payment" ? { payment_intent_data: { metadata: { kind: "topup", credits: String(credits.data.topup_credits) } } } : {}),
        success_url: `${back}?paid=1`,
        cancel_url: back,
      },
      { idempotencyKey: `checkout:${mode}:${userId}:${recent[0]?.id ?? "first"}` },
    );
    // The person may have deleted the account while Stripe was making the page.
    const still = await deps.db.from("accounts").select("closing").eq("user_id", userId).maybeSingle();
    if (still.error) throw new Error(still.error.message);
    if (!still.data || still.data.closing) {
      await stopAllPayments(deps.stripe, customer);
      throw new Refused(403, "closing", "This account is closed.");
    }
    if (!session.url) throw new Error("Stripe gave no checkout page");
    return { url: session.url };
  });
