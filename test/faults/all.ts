// Runs the seeds in parallel shards, each with its own Postgres, and adds up the reports.
// Usage: node test/faults/all.ts [seeds per shard] [shards] [out.json]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const [per = 60, shards = 4] = process.argv.slice(2, 4).map(Number);
const dir = mkdtempSync(path.join(tmpdir(), "quote-faults-"));
const codes = await Promise.all(Array.from({ length: shards }, (_, i) => new Promise<number>((done) => {
  const c = spawn(process.execPath, [path.join(import.meta.dirname, "run.ts"), String(per), String(1 + i * per), `${dir}/${i}.json`], { stdio: ["ignore", "ignore", "inherit"] });
  c.on("exit", (code) => done(code ?? 1));
})));
const parts = codes.map((_, i) => JSON.parse(readFileSync(`${dir}/${i}.json`, "utf8")));
const sum = (mode: string) => Object.fromEntries(Object.keys(parts[0][mode]).map((k) => [k, parts.reduce((n, p) => n + p[mode][k], 0)]));
const total = { seeds: `1-${per * shards}`, postgres: parts[0].postgres, seconds: Math.max(...parts.map((p) => p.seconds)), ours: sum("ours"), simple: sum("simple") };
if (process.argv[4]) writeFileSync(process.argv[4], `${JSON.stringify(total, null, 2)}\n`);
console.table(Object.fromEntries(Object.keys(total.ours).map((k) => [k, { ours: total.ours[k], simple: total.simple[k] }])));
console.log(`${total.seconds} s, exit codes ${codes}`);
process.exitCode = Math.max(...codes);
