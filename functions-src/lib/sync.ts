import { readStripe, stopAllPayments } from "./stripe.ts";
import { type Cause, type Deps, rpc } from "./types.ts";

interface Applied {
  state: "applied" | "stale" | "gone";
  plan?: "free" | "pro";
  changed?: boolean;
  closing?: boolean;
}

/** Makes our account match Stripe. Ticket first, then read, then apply; if someone newer applied meanwhile, read again. */
export async function syncAccount(deps: Deps, userId: string, customer: string, cause: Cause, eventType?: string): Promise<Applied> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const ticket = await rpc<number>(deps.db, "take_ticket");
    const seen = await readStripe(deps.stripe, customer);
    const result = await rpc<Applied>(deps.db, "apply_billing", {
      p_user: userId,
      p_ticket: ticket,
      p_seen: seen,
      p_cause: cause,
      p_event: eventType ?? null,
    });
    if (result.state === "stale") continue;
    // Someone paid while the account was being deleted, or right after.
    if (result.state === "gone" || result.closing) await stopAllPayments(deps.stripe, customer);
    return result;
  }
  throw new Error("the account kept changing while we read Stripe");
}
