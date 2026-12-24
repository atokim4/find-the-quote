// Points a finished build at a Supabase project: writes dist/config.json and dist/_headers. No rebuild needed.
//   node dev/configure.ts https://abcd.supabase.co sb_publishable_… [https://github.com/…]
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

export function configure(dist: string, address: string, publishableKey: string, sourceUrl?: string) {
  const url = new URL(address);
  if (!existsSync(path.join(dist, "index.html"))) throw new Error("Run `npm run build` first.");
  // An old-style key is a JWT that names its role; the server key must never end up in a web page.
  const role = publishableKey.split(".").length === 3 ? (JSON.parse(Buffer.from(publishableKey.split(".")[1]!, "base64url").toString()) as { role?: string }).role : undefined;
  if (publishableKey.startsWith("sb_secret_") || role === "service_role") throw new Error("That is the SECRET key. Use the publishable (anon) key.");
  if (!publishableKey.startsWith("sb_publishable_") && role !== "anon") throw new Error("That doesn't look like a publishable key.");
  writeFileSync(path.join(dist, "config.json"), `${JSON.stringify({ supabaseUrl: url.origin, publishableKey, ...(sourceUrl ? { sourceUrl } : {}) }, null, 2)}\n`);
  const policy = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self' ${url.origin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  writeFileSync(path.join(dist, "_headers"), `/*\n  Content-Security-Policy: ${policy}\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Permissions-Policy: camera=(), microphone=(), geolocation=()\n/config.json\n  Cache-Control: no-cache\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n`);
}

if (process.argv[1] === import.meta.filename) {
  const [address, key, source] = process.argv.slice(2);
  if (!address || !key) throw new Error("Usage: node dev/configure.ts <project url> <publishable key> [source url]");
  configure(path.resolve(import.meta.dirname, "../dist"), address, key, source);
  console.log("dist/ is ready to upload");
}
