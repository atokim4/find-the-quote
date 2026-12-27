// The page that stands in for Stripe's own pages when payments are simulated. It changes the simulated books and sends the
// messages Stripe would send, signed, to our real webhook. The app learns about it the same way it learns about real payments.
import Stripe from "stripe";
import { forPerson, Refused } from "./lib/http.ts";
import { commit, happen, MONTH, readBooks, type Step } from "./lib/simulated-stripe.ts";
import { type Facts, letter, type NoticeKind } from "./lib/notices.ts";
import { cancelUrl, sendDue } from "./lib/outbox.ts";
import { syncAccount } from "./lib/sync.ts";
import { type Deps, rpc } from "./lib/types.ts";

const STEPS = new Set<Step>(["pay", "month_paid", "month_declined", "card_replaced", "cancel_later", "cancel_undo", "cancel_now", "refund_full", "refund_half"]);
const ENOUGH = 150;

/** A month is about to pass. First goes out what the timer would have sent during it. */
async function sendUntil(deps: Deps, userId: string, customer: string, moment: number) {
  await syncAccount(deps, userId, customer, "person");
  const { data, error } = await deps.db.from("notices").select("send_at").eq("user_id", userId).eq("status", "planned").lte("send_at", new Date(moment * 1000).toISOString()).order("send_at");
  if (error) throw new Error(error.message);
  for (const n of data) await sendDue(deps, userId, Math.max(deps.now(), Date.parse(n.send_at) / 1000)); // each on its own day
}
/** Time stands still and the past moves back instead, so the notices and the dates in their texts move with it. */
async function movePast(deps: Deps, userId: string, seconds: number) {
  const { data, error } = await deps.db.from("notices").select("id, kind, facts, sent_at").eq("user_id", userId).eq("status", "sent");
  if (error) throw new Error(error.message);
  const letters = data.map((n) => {
    const facts = n.facts as Facts;
    const when = Object.fromEntries(Object.entries(facts.when).map(([k, v]) => [k, v - seconds])) as Facts["when"];
    if (when.next) when.next = when.at + MONTH; // planned by the calendar, but here a month is 30 days
    return { id: n.id, ...letter(n.kind as NoticeKind, { ...facts, when }, Date.parse(n.sent_at) / 1000 - seconds, cancelUrl(deps)) };
  });
  await rpc(deps.db, "shift_notices", { p_user: userId, p_seconds: seconds, p_letters: letters });
}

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
    if (body.action === "do" && body.step === "half_year") Object.assign(body, { step: "month_paid", times: 6 });
    if (body.action !== "do" || !STEPS.has(body.step as Step)) throw new Refused(400, "bad_action", "Unknown action.");
    if (!customer) throw new Refused(409, "no_billing", "Start with a plan or extra credits on the billing page.");
    if (books.length > ENOUGH) throw new Refused(429, "enough", "That is enough payment history for one demo account. Start a new one to go on.");
    if (!(await rpc<boolean | null>(deps.db, "count_step", { p_user: userId }))) throw new Refused(429, "enough", "That is enough for one day. More steps open at midnight UTC.");
    const messages: { type: string; answer: number | null }[] = [];
    for (let left = body.times === 6 ? 6 : 1; left > 0; left--) messages.push(...(await one(deps, userId, customer, body.step as Step, body)));
    return { messages };
  });

async function one(deps: Deps, userId: string, customer: string, step: Step, body: Record<string, unknown>) {
  const now = deps.now();
  const before = await readBooks(deps.db, customer);
  const passes = step === "month_paid" || step === "month_declined";
  const end = before.find((r) => r.kind === "subscription" && r.data.status === "active")?.data.items.data[0].current_period_end as number | undefined;
  if (passes && end) await sendUntil(deps, userId, customer, end - 1);
  const result = happen(before, customer, step, typeof body.target === "string" ? body.target : undefined, now);
  if (!result) throw new Refused(409, "not_now", "That can't happen in the current state. Reload the page to see what changed.");
  if (!(await commit(deps.db, result.rows))) throw new Refused(409, "changed", "Something else changed at the same moment. Try again.");
  if (passes && end) await movePast(deps, userId, end - now);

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
  // The timer would look within minutes; nobody wants to wait for it here. A lost message stays lost.
  if (!body.lose) await syncAccount(deps, userId, customer, "person").then(() => sendDue(deps, userId));
  return messages;
}
