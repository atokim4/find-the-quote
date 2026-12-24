import type { Deps } from "./types.ts";

export class Refused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const cors = (appUrl: string) => ({
  "access-control-allow-origin": appUrl,
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
  vary: "origin",
});

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** Wraps a function the browser calls: CORS, JSON body, readable errors. */
export async function forBrowser(req: Request, deps: Deps, run: (body: () => Promise<Record<string, unknown>>) => Promise<unknown>): Promise<Response> {
  const headers = cors(deps.env.appUrl);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  try {
    if (req.method !== "POST") throw new Refused(405, "method", "Use POST.");
    const body = async () => {
      const read: unknown = await req.json().catch(() => null);
      if (!read || typeof read !== "object" || Array.isArray(read)) throw new Refused(400, "bad_json", "Send a JSON object.");
      return read as Record<string, unknown>;
    };
    return json(await run(body), 200, headers);
  } catch (error) {
    if (error instanceof Refused) return json({ error: error.message, code: error.code }, error.status, headers);
    console.error(error instanceof Error ? error.message : "unknown error");
    return json({ error: "Something went wrong on our side. Try again.", code: "server" }, 500, headers);
  }
}

/** The same, for signed-in people only. The login is checked before anything else is read. */
export const forPerson = (req: Request, deps: Deps, run: (userId: string, body: Record<string, unknown>, email: string | undefined) => Promise<unknown>) =>
  forBrowser(req, deps, async (body) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const { data, error } = token ? await deps.db.auth.getUser(token) : { data: { user: null }, error: null };
    if (error || !data.user) throw new Refused(401, "signed_out", "Sign in first.");
    return run(data.user.id, await body(), data.user.email);
  });

export const sameSecret = async (a: string, b: string) => {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return a.length > 0 && x.every((v, i) => v === y[i]);
};
