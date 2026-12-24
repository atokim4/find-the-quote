import { forBrowser, Refused } from "./lib/http.ts";
import { type Deps, rpc } from "./lib/types.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
async function keyedHash(secret: string, text: string) {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(text)))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** No login needed: says how payments work here, and makes throwaway accounts. The cap on new accounts sits in the database. */
export const handleDemo = (req: Request, deps: Deps) =>
  forBrowser(req, deps, async (read) => {
    const body = await read();
    if (body.action === "info") return { payments: deps.simulated ? "simulated" : "stripe_test" };
    if (body.action !== "start") throw new Refused(400, "bad_action", "Unknown action.");
    // Cloudflare, which sits in front of Supabase, sets its own header; the start of the other list can be written by the visitor.
    // Without either (local runs) only the cap for everybody counts.
    const address = (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0])?.trim();
    if (address && !(await rpc<boolean | null>(deps.db, "count_demo", { p_source: await keyedHash(deps.env.sweepSecret, `${new Date().toISOString().slice(0, 13)} ${address}`) })))
      throw new Refused(429, "too_many_demos", "This network has opened enough demo accounts for now. Try again at the top of the hour, or sign up with any email address.");
    const email = `demo-${crypto.randomUUID()}@example.com`;
    const password = `${crypto.randomUUID()}aA1!`;
    const { error } = await deps.db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) {
      if (await rpc<boolean>(deps.db, "signups_full")) throw new Refused(429, "signups_full", "All new accounts for this hour are taken. More open at the top of the next hour.");
      throw new Error(error.message);
    }
    return { email, password };
  });
