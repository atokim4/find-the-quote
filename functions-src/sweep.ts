import { continueDeletion } from "./lib/deletion.ts";
import { json, sameSecret } from "./lib/http.ts";
import { syncAccount } from "./lib/sync.ts";
import { type Deps, rpc } from "./lib/types.ts";

const ACCOUNTS_PER_RUN = 25;

/** Runs on a timer. Gives back lost credits, finishes deletions, and compares the longest-unchecked accounts with Stripe. */
export async function handleSweep(req: Request, deps: Deps): Promise<Response> {
  if (!(await sameSecret(req.headers.get("x-sweep-secret") ?? "", deps.env.sweepSecret))) return json({ error: "Not allowed" }, 401);
  const report = { credits_returned: 0, demos_closed: 0, deletions_finished: 0, checked: 0, repaired: 0, failed: 0 };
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
  for (const a of accounts.data) {
    try {
      const result = await syncAccount(deps, a.user_id, a.stripe_customer_id, "sweep");
      report.checked++;
      if (result.changed) report.repaired++;
    } catch (error) {
      report.failed++;
      console.error("sweep:", error instanceof Error ? error.message : "unknown");
    }
  }
  return json(report, report.failed ? 207 : 200);
}
