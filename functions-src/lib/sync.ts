import { type NoticeSettings, runsUntil, wantedNotices } from "./notices.ts";
import { readStripe, type Seen, stopAllPayments } from "./stripe.ts";
import { type Cause, type Deps, rpc } from "./types.ts";

interface Applied {
  state: "applied" | "stale" | "gone";
  plan?: "free" | "pro";
  changed?: boolean;
  closing?: boolean;
  /** What was read and applied; missing when the account is gone. */
  seen?: Seen;
}

/** Makes our account match Stripe. Ticket first, then read, then apply; if someone newer applied meanwhile, read again. */
export async function syncAccount(deps: Deps, userId: string, customer: string, cause: Cause, eventType?: string): Promise<Applied> {
  let changed = false;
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
    changed ||= !!result.changed;
    // Someone paid while the account was being deleted, or right after.
    if (result.state === "gone") {
      await stopAllPayments(deps.stripe, customer);
      return result;
    }
    // The notices follow the same reading. If we die before this, the timer reads again.
    const settings = await deps.db.from("settings").select("reminder_days, early_reminder_days, cooling_off_refund").single<NoticeSettings>();
    if (settings.error) throw new Error(settings.error.message);
    const now = deps.now();
    const planned = await rpc<string>(deps.db, "plan_notices", { p_user: userId, p_ticket: ticket, p_wanted: wantedNotices(seen, now, deps.env.noticeRulesFrom, settings.data), p_until: runsUntil(seen), p_now: now });
    // Overtaken by a newer reading whose notices may not be planned yet. Sending now would go by the old plan.
    if (planned === "stale") continue;
    if (result.closing) await stopAllPayments(deps.stripe, customer);
    return { ...result, changed, seen };
  }
  throw new Error("the account kept changing while we read Stripe");
}
