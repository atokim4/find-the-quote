// Several visitors press "Try it" at the same moment on the public address. Usage: node test/live-crowd.ts SITE [visitors]
import { chromium } from "playwright-core";
const [site, n = "4"] = process.argv.slice(2) as [string, string?];
const browser = await chromium.launch({ channel: "chrome" });
const seen = await Promise.all(Array.from({ length: Number(n) }, async () => {
  const page = await (await browser.newContext()).newPage();
  let stopped = 0;
  page.on("response", (r) => { if (r.status() === 546) stopped++; });
  const start = Date.now();
  try {
    await page.goto(site);
    await page.getByRole("button", { name: "Try it with two sample interviews" }).click();
    await page.getByLabel("Describe what was said").waitFor({ timeout: 80_000 });
    await page.getByRole("button", { name: "feeling lonely at work" }).click();
    await page.locator(".hit").first().waitFor({ timeout: 40_000 });
    return { ok: true, seconds: Math.round((Date.now() - start) / 1000), stopped };
  } catch {
    return { ok: false, stopped, page: (await page.locator("body").innerText()).slice(0, 400) };
  }
}));
await browser.close();
for (const s of seen) console.log(JSON.stringify(s));
process.exit(seen.every((s) => s.ok) ? 0 : 1);
