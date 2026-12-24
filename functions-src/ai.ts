import { forPerson, Refused } from "./lib/http.ts";
import { type Deps, rpc } from "./lib/types.ts";

/** Hosted Supabase stops a request after 2 s of CPU. Four passages of the size the page makes fit with room to spare; eight do not. */
export const BATCH = 4;
const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type Reserved =
  | { state: "go"; use_id: string; attempt: number }
  | { state: "done"; result: unknown }
  | { state: "busy" }
  | { state: "refused"; why: "no_credits" | "daily_limit" | "app_limit" | "closing" | "key_reused" };

const WHY = {
  no_credits: [402, "You have no credits left. Add some, or wait for next month's."],
  daily_limit: [429, "That's today's limit for one person. It opens again at midnight UTC."],
  app_limit: [429, "This demo has used up its AI calls for today. Come back after midnight UTC."],
  closing: [403, "This account is closed."],
  key_reused: [422, "This request key was already used for something else."],
} as const;

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Hold a credit, run the call, spend the credit together with storing the result. No spend, no result. */
async function paidCall<T>(
  deps: Deps,
  userId: string,
  use: { key: string; kind: "index" | "search"; input: string },
  work: () => Promise<(useId: string, attempt: number) => Promise<T | null>>,
): Promise<T> {
  const held = await rpc<Reserved>(deps.db, "reserve_credit", { p_user: userId, p_key: use.key, p_kind: use.kind, p_input_hash: await sha256(use.input) });
  if (held.state === "done") return held.result as T;
  if (held.state === "busy") throw new Refused(409, "busy", "This request is still running. Try again in a moment.");
  if (held.state === "refused") throw new Refused(WHY[held.why][0], held.why, WHY[held.why][1]);

  let finish: (useId: string, attempt: number) => Promise<T | null>;
  try {
    finish = await work();
  } catch (error) {
    await rpc(deps.db, "return_credit", { p_use: held.use_id, p_attempt: held.attempt });
    console.error("AI call failed:", error instanceof Error ? error.message : "unknown");
    throw new Refused(502, "ai_failed", "The AI call failed. Your credit was given back.");
  }
  const result = await finish(held.use_id, held.attempt);
  if (result === null || (result as unknown) === false) throw new Refused(409, "too_slow", "This took too long and your credit was given back. Try again.");
  return result;
}

export const handleAi = (req: Request, deps: Deps) =>
  forPerson(req, deps, async (userId, body) => {
    if (body.action === "search") {
      const { key, query, transcript_id: transcript = null } = body;
      if (typeof key !== "string" || !UUID.test(key)) throw new Refused(400, "bad_key", "Send a request key (a UUID).");
      if (typeof query !== "string" || query.trim().length < 3 || query.length > 300) throw new Refused(400, "bad_query", "Search for 3 to 300 characters.");
      if (transcript !== null && (typeof transcript !== "string" || !UUID.test(transcript))) throw new Refused(400, "bad_transcript", "Unknown transcript.");
      const input = JSON.stringify([query.trim(), transcript]);
      const hits = await paidCall(deps, userId, { key: `search:${key}`, kind: "search", input }, async () => {
        const vector = await deps.embed(query.trim());
        return (id, attempt) => rpc<unknown[] | null>(deps.db, "settle_search", { p_use: id, p_attempt: attempt, p_embedding: JSON.stringify(vector), p_transcript: transcript });
      });
      return { hits };
    }

    if (body.action === "index") {
      const { transcript_id: transcript, batch } = body;
      if (typeof transcript !== "string" || !UUID.test(transcript)) throw new Refused(400, "bad_transcript", "Unknown transcript.");
      if (!Number.isInteger(batch) || (batch as number) < 0 || (batch as number) > 99) throw new Refused(400, "bad_batch", "Unknown part.");
      const from = (batch as number) * BATCH;
      const { data: passages, error } = await deps.db
        .from("passages")
        .select("id, body, asked")
        .eq("transcript_id", transcript)
        .eq("user_id", userId)
        .gt("position", from)
        .lte("position", from + BATCH)
        .order("position");
      if (error) throw new Error(error.message);
      if (!passages.length) throw new Refused(404, "not_found", "There is no such part of this transcript.");
      await paidCall(deps, userId, { key: `index:${transcript}:${batch}`, kind: "index", input: `${transcript}:${batch}` }, async () => {
        const vectors: { id: number; embedding: string }[] = [];
        for (const p of passages) vectors.push({ id: p.id, embedding: JSON.stringify(await deps.embed([p.asked, p.body].filter(Boolean).join(" "))) });
        return (id, attempt) => rpc<boolean>(deps.db, "settle_index", { p_use: id, p_attempt: attempt, p_vectors: vectors });
      });
      return { indexed: passages.length };
    }
    throw new Refused(400, "bad_action", "Unknown action.");
  });
