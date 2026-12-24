import type Stripe from "stripe";
import { json } from "./lib/http.ts";
import { syncAccount } from "./lib/sync.ts";
import { type Deps, rpc } from "./lib/types.ts";

export const EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.refunded",
  "charge.dispute.created",
]);

/** Whose event is it? Our own records first; the note we left on the Stripe customer only as a fallback. */
async function ownerOf(deps: Deps, customer: string): Promise<string | null> {
  const known = await deps.db.from("accounts").select("user_id").eq("stripe_customer_id", customer).maybeSingle();
  if (known.error) throw new Error(known.error.message);
  if (known.data) return known.data.user_id;
  const closed = await deps.db.from("deletions").select("user_id").eq("stripe_customer_id", customer).maybeSingle();
  if (closed.error) throw new Error(closed.error.message);
  if (closed.data) return closed.data.user_id;
  const found = await deps.stripe.customers.retrieve(customer);
  const userId = found.deleted ? undefined : found.metadata.user_id;
  if (!userId) return null;
  const linked = await rpc<string | null>(deps.db, "link_customer", { p_user: userId, p_customer: customer });
  return linked === customer ? userId : null;
}

/** A Stripe message only tells us that something changed for a customer. What changed, we read from Stripe. */
export async function handleWebhook(req: Request, deps: Deps): Promise<Response> {
  const signature = req.headers.get("stripe-signature");
  if (!signature) return json({ error: "Missing signature" }, 400);
  let event: Stripe.Event;
  try {
    event = await deps.stripe.webhooks.constructEventAsync(await req.text(), signature, deps.env.webhookSecret);
  } catch {
    return json({ error: "Invalid signature" }, 400);
  }
  if (!EVENTS.has(event.type)) return json({ received: true, ignored: event.type });

  const object = event.data.object as { id: string; customer?: string | { id: string } | null };
  let customer = typeof object.customer === "string" ? object.customer : (object.customer?.id ?? null);
  if (event.type === "customer.deleted") customer = object.id;

  let claimed = false;
  try {
    if (event.type === "charge.dispute.created") {
      const charge = (event.data.object as Stripe.Dispute).charge;
      const read = await deps.stripe.charges.retrieve(typeof charge === "string" ? charge : charge.id);
      customer = typeof read.customer === "string" ? read.customer : (read.customer?.id ?? null);
    }
    if (!customer) return json({ received: true, ignored: "no customer" });
    const claim = await rpc<"go" | "done" | "busy">(deps.db, "claim_event", { p_id: event.id, p_type: event.type, p_customer: customer });
    if (claim === "done") return json({ received: true, duplicate: true });
    if (claim === "busy") return json({ error: "Still working on this event" }, 409); // Stripe tries again later
    claimed = true;
    const userId = await ownerOf(deps, customer);
    if (userId) await syncAccount(deps, userId, customer, "webhook", event.type);
    await rpc(deps.db, "finish_event", { p_id: event.id, p_status: "done", p_note: userId ? null : "not our customer" });
    return json({ received: true });
  } catch (error) {
    const note = error instanceof Error ? error.message : "unknown error";
    console.error(`webhook ${event.type}: ${note}`);
    if (claimed) await rpc(deps.db, "finish_event", { p_id: event.id, p_status: "failed", p_note: note }).catch(() => {});
    return json({ error: "Could not handle this event yet" }, 500); // Stripe tries again later
  }
}
