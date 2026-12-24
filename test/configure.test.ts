import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { configure } from "../dev/configure.ts";
import { signJwt } from "../dev/stack.ts";
import { isTestKey } from "../functions-src/lib/stripe.ts";

const dist = mkdtempSync(path.join(tmpdir(), "quote-conf-"));
after(() => rmSync(dist, { recursive: true, force: true }));

test("a build is needed first", () => assert.throws(() => configure(dist, "https://a.supabase.co", "sb_publishable_x"), /npm run build/));
test("the secret key can't end up in the page, in its old or new form", () => {
  writeFileSync(`${dist}/index.html`, "");
  assert.throws(() => configure(dist, "https://a.supabase.co", "sb_secret_abc"), /SECRET/);
  assert.throws(() => configure(dist, "https://a.supabase.co", signJwt({ role: "service_role" }, "x")), /SECRET/);
  assert.throws(() => configure(dist, "https://a.supabase.co", "whatever"), /publishable/);
});
test("the page may only talk to its own project", () => {
  configure(dist, "https://a.supabase.co/some/path", "sb_publishable_x");
  assert.deepEqual(JSON.parse(readFileSync(`${dist}/config.json`, "utf8")), { supabaseUrl: "https://a.supabase.co", publishableKey: "sb_publishable_x" });
  assert.match(readFileSync(`${dist}/_headers`, "utf8"), /connect-src 'self' https:\/\/a\.supabase\.co;/);
});

test("only Stripe test keys are accepted, of every kind", () => {
  for (const kind of ["sk", "rk", "rkcs"]) {
    assert.equal(isTestKey(`${kind}_test_abc`), true);
    assert.equal(isTestKey(`${kind}_live_abc`), false);
  }
  for (const odd of ["", "sk_live__test_", "sk_live_sk_test_", " sk_test_x", "pk"]) assert.equal(isTestKey(odd), false);
});
