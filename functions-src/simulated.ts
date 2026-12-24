// The page that stands in for Stripe's own pages when payments are simulated. It changes the simulated books and sends the
// messages Stripe would send, signed, to our real webhook. The app learns about it the same way it learns about real payments.
import Stripe from "stripe";
import { forPerson, Refused } from "./lib/http.ts";
import { commit, happen, readBooks, type Step } from "./lib/simulated-stripe.ts";
import { type Deps, rpc } from "./lib/types.ts";

const STEPS = new Set<Step>(["pay", "month_paid", "month_declined", "card_replaced", "cancel_later", "cancel_undo", "cancel_now", "refund_full", "refund_half"]);
const ENOUGH = 150;

export const handleSimulated = (req: Request, deps: Deps) =>
  forPerson(req, deps, async (userId, body) => {
    if (!deps.simulated) throw new Refused(404, "not_simulated", "Payments go through Stripe's own test pages here.");
    const { data: account, error } = await deps.db.from("accounts").select("stripe_customer_id, closing").eq("user_id", userId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!account || account.closing) throw new Refused(403, "closing", "This account is closed.");
    const customer = account.stripe_customer_id as string | null;
    const books = customer ? await readBooks(deps.db, customer) : [];

    if (body.action === "look") {
      const of = (kind: string) => books.filter((r) => r.kind === kind).map((r) => r.data);
      return {
        sessions: of("session").map((s) => ({ id: s.id, mode: s.mode, status: s.status })),
        subscription: of("subscription").map((s) => ({ status: s.status, cancels: s.cancel_at_period_end, period_end: s.items.data[0].current_period_end }))[0] ?? null,
        payments: of("payment_intent").filter((p) => p.status === "succeeded").map((p) => ({
          id: p.id, what: p.metadata.kind === "topup" ? "topup" : "pro", amount: p.latest_charge.amount, refunded: p.latest_charge.amount_refunded,
        })),
      };
    }
    if (body.action !== "do" || !STEPS.has(body.step as Step)) throw new Refused(400, "bad_action", "Unknown action.");
    if (!customer) throw new Refused(409, "no_billing", "Start with a plan or extra credits on the billing page.");
    if (books.length > ENOUGH) throw new Refused(429, "enough", "That is enough payment history for one demo account. Start a new one to go on.");
    if (!(await rpc<boolean | null>(deps.db, "count_step", { p_user: userId }))) throw new Refused(429, "enough", "That is enough for one day. More steps open at midnight UTC.");
    const result = happen(books, customer, body.step as Step, typeof body.target === "string" ? body.target : undefined, Math.floor(Date.now() / 1000));
    if (!result) throw new Refused(409, "not_now", "That can't happen in the current state. Reload the page to see what changed.");
    if (!(await commit(deps.db, result.rows))) throw new Refused(409, "changed", "Something else changed at the same moment. Try again.");

    // From here on "Stripe" has the money. Whatever goes wrong with a message is what the regular check is for.
    const messages: { type: string; answer: number | null }[] = [];
    for (const m of result.messages) {
      const payload = JSON.stringify(m);
      const answer = body.lose
        ? null
        : await Stripe.webhooks
            .generateTestHeaderStringAsync({ payload, secret: deps.env.webhookSecret })
            .then((signature) => deps.simulated!.deliver(payload, signature))
            .catch(() => 0);
      messages.push({ type: m.type, answer });
    }
    return { messages };
  });
