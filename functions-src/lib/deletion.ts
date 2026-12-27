import { finishOpenLeavings } from "./leaving.ts";
import { sendDue } from "./outbox.ts";
import { stopAllPayments } from "./stripe.ts";
import { syncAccount } from "./sync.ts";
import { type Deps, rpc } from "./types.ts";

interface Deletion {
  user_id: string;
  stripe_customer_id: string | null;
  step: "cancel_subscription" | "delete_data" | "delete_login" | "done";
  attempts: number;
}

/** Runs the steps that are left. Payments stop first: if that fails, nothing is deleted yet. */
export async function continueDeletion(deps: Deps, job: Deletion): Promise<void> {
  const save = async (values: Record<string, unknown>) => {
    const { error } = await deps.db.from("deletions").update(values).eq("user_id", job.user_id);
    if (error) throw new Error(error.message);
  };
  try {
    if (job.step === "cancel_subscription") {
      if (job.stripe_customer_id) {
        await stopAllPayments(deps.stripe, job.stripe_customer_id);
        // Money promised by a cooling-off cancellation goes back first: the note about it is deleted with the account.
        await finishOpenLeavings(deps, job.user_id);
        // The end-of-contract notice has to leave before the account does: afterwards nobody knows whom to tell.
        await syncAccount(deps, job.user_id, job.stripe_customer_id, "person");
        await sendDue(deps, job.user_id);
      }
      await save({ step: (job.step = "delete_data") });
    }
    if (job.step === "delete_data") {
      await rpc(deps.db, "delete_account_data", { p_user: job.user_id });
      job.step = "delete_login";
    }
    if (job.step === "delete_login") {
      const { error } = await deps.db.auth.admin.deleteUser(job.user_id);
      if (error && error.status !== 404) throw new Error(error.message);
      await save({ step: "done", finished_at: new Date().toISOString(), last_error: null });
    }
  } catch (error) {
    await save({ attempts: job.attempts + 1, last_error: (error instanceof Error ? error.message : "unknown").slice(0, 300) }).catch(() => {});
    throw error;
  }
}
