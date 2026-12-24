// Takes every protection out, one at a time, in a throwaway copy, and checks that the named test fails and that it
// fails for the right reason (an assertion or a refusal, not a syntax error). Usage: node test/protections.ts [name part]
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type Protection, PROTECTIONS } from "./protection-list.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const TOOLS = process.env.TOOLS ?? path.resolve(ROOT, "../.tools");
const run = promisify(execFile);
const dir = mkdtempSync(path.join(tmpdir(), "quote-protections-"));
const list = PROTECTIONS.filter((p) => p.name.includes(process.argv[2] ?? ""));
const bad: string[] = [];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function check(p: Protection, i: number) {
  const copy = path.join(dir, String(i));
  for (const f of ["functions-src", "supabase", "test", "dev", "package.json"]) cpSync(path.join(ROOT, f), path.join(copy, f), { recursive: true });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(copy, "node_modules"));
  const file = path.join(copy, p.file);
  const text = readFileSync(file, "utf8");
  if (text.split(p.find).length !== 2) return void bad.push(`${p.name}: its text is not in ${p.file} exactly once`);
  writeFileSync(file, text.replace(p.find, () => p.instead));
  const out = await run(process.execPath, ["--test", "--test-reporter=spec", `--test-name-pattern=^${escape(p.test)}$`, `test/${p.suite}.test.ts`], { cwd: copy, env: { ...process.env, TOOLS }, timeout: 60_000 })
    .then((r) => ({ failed: false, text: r.stdout }), (e) => ({ failed: true, text: `${e.stdout}` }));
  const why = /(AssertionError|TypeError|SyntaxError|ERR_[A-Z_]+|error: [^\n]+|Error: [^\n]+)/.exec(out.text)?.[0] ?? "";
  const named = out.text.includes(`✖ ${p.test}`);
  const ok = out.failed && named && /AssertionError|ERR_ASSERTION/.test(out.text) && !/SyntaxError|did not start/.test(out.text);
  if (!ok) bad.push(`${p.name}: ${out.failed ? `failed for another reason (${why})` : "NOTHING FAILED"}`);
  console.log(`${ok ? "ok  " : "BAD "} ${p.name}`);
  rmSync(copy, { recursive: true, force: true });
}
const queue = list.map((p, i) => () => check(p, i));
await Promise.all(Array.from({ length: 4 }, async () => { for (let job = queue.shift(); job; job = queue.shift()) await job(); }));
rmSync(dir, { recursive: true, force: true });
console.log(`${list.length - bad.length} of ${list.length} protections: the named test fails without it`);
if (bad.length) { console.log(bad.join("\n")); process.exitCode = 1; }
