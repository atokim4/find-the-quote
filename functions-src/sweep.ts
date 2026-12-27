import { continueDeletion } from "./lib/deletion.ts";
import { json, sameSecret } from "./lib/http.ts";
import { finishLeaving, type Leaving } from "./lib/leaving.ts";
import { sendDue } from "./lib/outbox.ts";
import { syncAccount } from "./lib/sync.ts";
import { type Deps, rpc } from "./lib/types.ts";

const ACCOUNTS_PER_RUN = 25;

/** Runs on a timer. Gives back lost credits, finishes deletions, and compares the longest-unchecked accounts with Stripe. */
export async function handleSweep(req: Request, deps: Deps): Promise<Response> {
  if (!(await sameSecret(req.headers.get("x-sweep-secret") ?? "", deps.env.sweepSecret))) return json({ error: "Not allowed" }, 401);
  const report = { credits_returned: 0, demos_closed: 0, deletions_finished: 0, checked: 0, repaired: 0, refunds_finished: 0, notices_sent: 0, notices_missed: 0, failed: 0 };
  report.credits_returned = await rpc<number>(deps.db, "return_lost_holds");
  report.demos_closed = await rpc<number>(deps.db, "close_old_demos");
  await rpc(deps.db, "tidy_up");

  const jobs = await deps.db.from("deletions").select("user_id, stripe_customer_id, step, attempts").neq("step", "done").order("attempts").order("started_at").limit(25);
  if (jobs.error) throw new Error(jobs.error.message);
  for (const job of jobs.data) {
    try {
      await continueDeletion(deps, job);
      report.deletions_finished++;
    } catch {
      report.failed++;
    }
  }

  // Cooling-off cancellations that stopped halfway: the money has to go back.
  const leaving = await deps.db.from("leavings").select("subscription_id, user_id, refunds, since, attempts").is("done_at", null).order("attempts").order("asked_at").limit(25);
  if (leaving.error) throw new Error(leaving.error.message);
  for (const job of leaving.data) {
    try {
      await finishLeaving(deps, job as Leaving);
      report.refunds_finished++;
    } catch (error) {
      report.failed++;
      console.error("leaving:", error instanceof Error ? error.message : "unknown");
      await deps.db.from("leavings").update({ attempts: job.attempts + 1 }).eq("subscription_id", job.subscription_id);
    }
  }

  const settings = await deps.db.from("settings").select("recheck_minutes").single();
  if (settings.error) throw new Error(settings.error.message);
  const before = new Date(Date.now() - settings.data.recheck_minutes * 60_000).toISOString();
  const accounts = await deps.db
    .from("accounts")
    .select("user_id, stripe_customer_id")
    .not("stripe_customer_id", "is", null)
    .eq("closing", false)
    .or(`checked_at.is.null,checked_at.lt."${before}"`)
    .order("checked_at", { ascending: true, nullsFirst: true })
    .limit(ACCOUNTS_PER_RUN);
  if (accounts.error) throw new Error(accounts.error.message);
  // Marked before the check: an account that fails every time goes to the back of the line like any other.
  const marked = await deps.db.from("accounts").update({ checked_at: new Date().toISOString() }).in("user_id", accounts.data.map((a) => a.user_id));
  if (marked.error) throw new Error(marked.error.message);
  const fresh = new Set<string>();
  for (const a of accounts.data) {
    try {
      const result = await syncAccount(deps, a.user_id, a.stripe_customer_id, "sweep");
      fresh.add(a.user_id);
      report.checked++;
      if (result.changed) report.repaired++;
    } catch (error) {
      report.failed++;
      console.error("sweep:", error instanceof Error ? error.message : "unknown");
    }
  }

  const due = await rpc<{ user_id: string; stripe_customer_id: string }[]>(deps.db, "people_with_due_notices", { p_now: deps.now(), p_limit: ACCOUNTS_PER_RUN });
  const tried = new Set(accounts.data.map((a) => a.user_id));
  for (const person of due) {
    if (tried.has(person.user_id) && !fresh.has(person.user_id)) continue; // failed a moment ago; counted already
    try {
      // A reminder must not go to somebody who cancelled a minute ago and whose message got lost.
      if (!fresh.has(person.user_id)) await syncAccount(deps, person.user_id, person.stripe_customer_id, "sweep");
      report.notices_sent += await sendDue(deps, person.user_id);
    } catch (error) {
      report.failed++;
      console.error("notice:", error instanceof Error ? error.message : "unknown");
    }
  }
  // All there have ever been. Whoever runs this has to look into each one: the customer may have a right to cancel because of it (5.1).
  const missed = await deps.db.from("notices").select("id", { count: "exact", head: true }).eq("status", "missed");
  if (missed.error) throw new Error("the missed notices could not be counted");
  report.notices_missed = missed.count ?? 0;
  return json(report, report.failed ? 207 : 200);
}
