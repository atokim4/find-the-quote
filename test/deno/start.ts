// Starts the bundled files, exactly as deployed, each in its own Deno process, behind the local Supabase stack.
// The embedding model exists only on Supabase, so here a stand-in takes its place. Needs DENO (path).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { freePort, startStack } from "../../dev/stack.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");

export async function startDeno(stripeEnv: Record<string, string>) {
  const stack = await startStack();
  const secret = "whsec_deno_check", sweepSecret = randomUUID();
  const dir = mkdtempSync(path.join(tmpdir(), "quote-deno-"));
  const ports: Record<string, number> = { ai: 0, billing: 0, "stripe-webhook": 0, account: 0, sweep: 0, demo: 0, "simulated-stripe": 0 };
  for (const name of Object.keys(ports)) ports[name] = await freePort();
  const children = Object.keys(ports).map((name) => {
    writeFileSync(`${dir}/${name}.ts`, `globalThis.Supabase = { ai: { Session: class { async run(t) { const v = Array.from({ length: 384 }, (_, i) => Math.sin(i + t.length)); const n = Math.hypot(...v); return v.map((x) => x / n); } } } };\nawait import("file://${ROOT}/supabase/functions/${name}/index.ts");\n`);
    const c = spawn(process.env.DENO ?? "deno", ["run", "--no-check", "--no-lock", "--node-modules-dir=none", "--allow-net", "--allow-env", "--allow-read", "--allow-sys", `${dir}/${name}.ts`], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DENO_DIR: process.env.DENO_DIR ?? `${dir}/cache`, DENO_SERVE_ADDRESS: `tcp:127.0.0.1:${ports[name]}`, SUPABASE_URL: stack.url, SUPABASE_SERVICE_ROLE_KEY: stack.serviceKey,
        STRIPE_WEBHOOK_SECRET: secret, SWEEP_SECRET: sweepSecret, APP_URL: "http://localhost:5173", ...stripeEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });
    c.stderr.on("data", (d) => /error/i.test(String(d)) && console.error(`${name}: ${String(d).slice(0, 400)}`));
    process.once("exit", () => c.kill("SIGKILL"));
    return c;
  });
  stack.onFunctions(async (req, name) => fetch(`http://127.0.0.1:${ports[name]}/`, { method: req.method, headers: req.headers, body: req.body && (await req.arrayBuffer()) }));
  for (const [name, p] of Object.entries(ports)) {
    for (let i = 0; ; i++) {
      if (await fetch(`http://127.0.0.1:${p}/`, { method: "OPTIONS" }).then(() => true, () => false)) break;
      if (i > 160) throw new Error(`${name} did not start in Deno`);
      await sleep(250);
    }
  }
  const http = async (url: string, body: object, headers: Record<string, string> = {}) => {
    const r = await fetch(stack.url + url, { method: "POST", headers: { apikey: stack.anonKey, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const stop = async () => {
    children.forEach((c) => c.kill());
    await stack.stop();
  };
  return { stack, http, secret, sweepSecret, stop };
}
export const ok = (what: string) => console.log(`ok   ${what}`);
