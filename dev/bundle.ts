// Turns functions-src into one readable file per function, ready to paste into the Supabase dashboard.
// `node dev/bundle.ts --check` fails when the committed files are out of date.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const { dependencies } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { dependencies: Record<string, string> };
const check = process.argv.includes("--check");
let stale = 0;
for (const file of readdirSync(path.join(ROOT, "functions-src/entries"))) {
  const name = file.replace(/\.ts$/, "");
  const out = path.join(ROOT, "supabase/functions", name, "index.ts");
  const result = await build({
    entryPoints: [path.join(ROOT, "functions-src/entries", file)], bundle: true, write: false, format: "esm", target: "es2023", charset: "utf8", legalComments: "none",
    plugins: [{ name: "npm-imports", setup: (b) => void b.onResolve({ filter: /^[@a-z]/ }, (a) => ({ path: `npm:${a.path}@${dependencies[a.path]}`, external: true })) }],
  });
  const text = `// Generated from functions-src/ by \`npm run bundle\`. Edit there, not here.\n${result.outputFiles[0]!.text}`;
  if (check) {
    let now = "";
    try { now = readFileSync(out, "utf8"); } catch { /* not there yet */ }
    if (now !== text) { console.log(`out of date: ${name}`); stale++; }
  } else {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, text);
    console.log(`${name}: ${Math.round(text.length / 1024)} KB`);
  }
}
process.exitCode = stale ? 1 : 0;
