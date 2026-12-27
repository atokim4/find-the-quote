// The same walk as walk.ts against the public address, without the parts that need the database. Each width opens one demo account.
// Usage: node test/live-walk.ts https://find-the-quote.pages.dev [picture folder]
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { type Browser, chromium, type Page } from "playwright-core";

const SITE = process.argv[2]!;
const shots = process.argv[3];
if (shots) mkdirSync(shots, { recursive: true });
const browser: Browser = await chromium.launch({ channel: "chrome" });
const problems: string[] = [];

async function walk(name: string, width: number, height: number) {
  const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
  const page: Page = await context.newPage();
  page.setDefaultTimeout(20_000);
  // 403 on logout: signing out of an account that was just deleted. The login is dropped in the browser all the same.
  page.on("console", (m) => m.type() === "error" && !(/status of 403/.test(m.text()) && m.location().url.includes("/auth/v1/logout")) && !/status of (402|409|429)/.test(m.text()) && problems.push(`${name}: ${m.text()} ${m.location().url}`));
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  let n = 0;
  const look = async (what: string) => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) problems.push(`${name}/${what}: ${wide}px too wide`);
    if (shots) await page.screenshot({ path: `${shots}/${name}-${String(++n).padStart(2, "0")}-${what}.png`, fullPage: true });
  };
  const press = (label: string | RegExp) => page.getByRole("button", { name: label }).first().click();
  const see = (text: string | RegExp) => page.getByText(text).first().waitFor();
  const to = (path: string) => page.goto(`${SITE}/#/${path}`);

  await page.goto(SITE);
  await see("What this is");
  await look("welcome");
  assert.match(await page.locator("body").innerText(), /simulat|pretend/i);
  await press("Try it with two sample interviews");
  await page.getByLabel("Describe what was said").waitFor({ timeout: 20_000 });
  await look("search-start");
  await press("feeling lonely at work");
  await page.locator(".hit").first().waitFor();
  assert.ok((await page.locator(".hit").count()) >= 3);
  await press(/^Save$/);
  await page.locator(".hit .marked").first().waitFor();
  await look("results");
  await page.getByRole("link", { name: "Read around it" }).first().click();
  await page.locator(".script .here").waitFor();
  await look("transcript");

  await to("saved");
  await page.getByLabel("Note").fill("opening of part two");
  await page.getByLabel("Note").blur();
  await page.locator(".note [role=status]", { hasText: /^Saved$/ }).waitFor();
  const [sheet] = await Promise.all([page.waitForEvent("download"), press("Export as spreadsheet")]);
  assert.match(readFileSync(await sheet.path(), "utf8"), /opening of part two/);
  await look("saved");

  await to("transcripts/new");
  await page.getByLabel("Title").fill("My own");
  await page.getByLabel("Transcript", { exact: false }).last().waitFor();
  await page.locator("textarea").fill("Ann: Why did you leave?\nBo: Because the river froze over.\nAnn: And then?\nBo: Then I walked home.");
  await see(/2 passages, speakers: Bo/);
  await look("add");
  await press("Add transcript");
  await press("Make it searchable");
  await page.getByText("Not searchable yet").waitFor({ state: "detached" });
  await to("transcripts");
  await see("3 of 3 on the Free plan");
  await look("transcripts");

  // Paid but locked: the message is lost, the person checks and gets the plan.
  await to("billing");
  await look("billing-free");
  await press("Subscribe and pay $9 a month");
  await page.getByLabel(/Lose the message/).check();
  await look("checkout");
  await press("Pay with a pretend card");
  await page.getByRole("button", { name: "Check my payment now" }).waitFor({ timeout: 15_000 });
  await look("paid-but-locked");
  await press("Check my payment now");
  await see("The payment has arrived.");
  await see("500 of 500");
  await look("billing-pro");

  await press("Manage billing");
  await press("Let a month pass, card declined");
  await see("The last payment was declined.");
  await look("stand-in-declined");
  await to("billing");
  await see("Your card was declined");
  await look("billing-locked");
  await press("Manage billing");
  await press("Use a new card");
  await see(/Active, next payment/);
  await press("Cancel at the end of the month");
  await see(/Ends on/);
  await press("Refund half");
  await see(/\$4\.50 refunded/);
  await look("stand-in");

  // A second purchase whose message is lost: the older lines in the history must not pass for this payment.
  await to("billing");
  await press("Buy credits");
  await page.getByLabel(/Lose the message/).check();
  await press("Pay with a pretend card");
  await page.getByRole("button", { name: "Check my payment now" }).waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText("The payment has arrived.").count(), 0);
  await press("Check my payment now");
  await see("The payment has arrived.");

  // Another person's address and an address that doesn't exist look the same.
  await to("transcripts/00000000-0000-4000-8000-000000000000");
  await see("Transcript not found");
  await to("admin");
  await see("Nothing here");
  await to("account");
  const [mine] = await Promise.all([page.waitForEvent("download"), press("Download my data")]);
  assert.equal((JSON.parse(readFileSync(await mine.path(), "utf8")) as { transcripts: unknown[] }).transcripts.length, 3);
  await look("account");
  await page.getByLabel(/Type/).fill("delete my account");
  await press("Delete my account");
  await see("Your account and everything in it were deleted.");
  await context.close();
  console.log(`ok   ${name}`);
}

const done = await Promise.allSettled([walk("desktop", 1280, 860), walk("phone", 390, 844)]);
for (const d of done) if (d.status === "rejected") problems.push(String(d.reason));
await browser.close();
console.log(problems.length ? problems.join("\n") : "no console errors, nothing wider than the screen");
process.exit(problems.length ? 1 : 0);
