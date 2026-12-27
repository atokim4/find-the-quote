// The whole app on this machine: local Supabase parts, all functions, simulated payments and the built pages.
//   npm run build && npm run local        → http://localhost:5173
import { createReadStream, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { handleAccount } from "../functions-src/account.ts";
import { handleAi } from "../functions-src/ai.ts";
import { handleBilling } from "../functions-src/billing.ts";
import { handleDemo } from "../functions-src/demo.ts";
import { simulatedStripe } from "../functions-src/lib/simulated-stripe.ts";
import { mailbox } from "../functions-src/lib/outbox.ts";
import type { Deps } from "../functions-src/lib/types.ts";
import { handleSimulated } from "../functions-src/simulated.ts";
import { handleSweep } from "../functions-src/sweep.ts";
import { handleWebhook } from "../functions-src/webhook.ts";
import { configure } from "./configure.ts";
import { startStack } from "./stack.ts";

/** gte-small runs only on Supabase. This stand-in counts words, so here search finds shared words, not meaning. */
export const wordVector = async (text: string) => {
  const v = new Array<number>(384).fill(1e-3);
  for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let h = 7;
    for (const c of word.slice(0, 5)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 384]! += 1;
  }
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

export async function startLocal(port = 5173) {
  const built = path.resolve(import.meta.dirname, "../dist");
  if (!existsSync(`${built}/index.html`)) throw new Error("Run `npm run build` first.");
  const stack = await startStack();
  const appUrl = `http://localhost:${port}`;
  const db = createClient(stack.url, stack.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const deps: Deps = {
    db, stripe: simulatedStripe(db, appUrl), embed: wordVector, mail: mailbox(db), now: () => Math.floor(Date.now() / 1000),
    simulated: { deliver: async (body, signature) => (await fetch(`${stack.url}/functions/v1/stripe-webhook`, { method: "POST", headers: { "stripe-signature": signature }, body })).status },
    env: { webhookSecret: "whsec_local", sweepSecret: "sweep_local", proPrice: "price_simulated_pro", topupPrice: "price_simulated_topup", appUrl, noticeRulesFrom: "2000-01-01" },
  };
  const handlers: Record<string, (req: Request, d: Deps) => Promise<Response>> = {
    ai: handleAi, billing: handleBilling, account: handleAccount, demo: handleDemo, sweep: handleSweep, "stripe-webhook": handleWebhook, "simulated-stripe": handleSimulated,
  };
  stack.onFunctions(async (req, name) => handlers[name]?.(req, deps) ?? new Response("{}", { status: 404 }));

  // The same files and the same headers as on the host.
  const dist = mkdtempSync(path.join(tmpdir(), "quote-dist-"));
  cpSync(built, dist, { recursive: true });
  configure(dist, stack.url, stack.anonKey);
  const headers = Object.fromEntries(readFileSync(`${dist}/_headers`, "utf8").split("\n/config.json")[0]!.split("\n").slice(1).map((l) => [l.trim().split(": ")[0]!, l.trim().split(": ").slice(1).join(": ")]));
  const TYPE: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
  const pages = http.createServer((req, res) => {
    const file = path.join(dist, path.normalize(new URL(req.url ?? "/", appUrl).pathname).replace(/\/$/, "/index.html"));
    if (!file.startsWith(dist) || !existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { ...headers, "content-type": TYPE[path.extname(file)] ?? "application/octet-stream" });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => pages.listen(port, "127.0.0.1", r));
  return { stack, deps, appUrl, async stop() { pages.closeAllConnections(); pages.close(); rmSync(dist, { recursive: true, force: true }); await stack.stop(); } };
}

if (process.argv[1] === import.meta.filename) {
  const { appUrl } = await startLocal();
  console.log(`${appUrl}  (simulated payments; search here finds shared words, on Supabase it finds meaning)`);
}
