import { continueDeletion } from "./lib/deletion.ts";
import { forPerson, Refused } from "./lib/http.ts";
import { type Deps, rpc } from "./lib/types.ts";

export const handleAccount = (req: Request, deps: Deps) =>
  forPerson(req, deps, async (userId, body) => {
    if (body.action !== "delete" || body.confirm !== "delete my account") throw new Refused(400, "bad_action", "Type “delete my account” to confirm.");
    const job = await rpc<Parameters<typeof continueDeletion>[1]>(deps.db, "start_deletion", { p_user: userId });
    if (!job?.user_id) throw new Refused(404, "not_found", "This account is already gone.");
    try {
      await continueDeletion(deps, job);
      return { state: "deleted" };
    } catch {
      // The account is closed from here on; the sweep finishes the rest.
      return { state: "in_progress" };
    }
  });
