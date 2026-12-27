// Walks through the built app in a real Chrome, at desktop and phone width: demo, search, save, plans, lost message, refunds,
// export, deletion. Both widths run at the same time, each with its own account. Usage: npm run build && npm run walk [picture folder]
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { type Browser, chromium, type Page } from "playwright-core";
import { startLocal } from "../dev/local.ts";
import { handleSweep } from "../functions-src/sweep.ts";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const app = await startLocal();
const browser: Browser = await chromium.launch({ channel: "chrome" });
const problems: string[] = [];

async function walk(name: string, width: number, height: number) {
  const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
  const page: Page = await context.newPage();
  page.setDefaultTimeout(8000);
  // 403 on logout: signing out of an account that was just deleted. The login is dropped in the browser all the same.
  page.on("console", (m) => m.type() === "error" && !(/status of 403/.test(m.text()) && m.location().url.includes("/auth/v1/logout")) && !/status of (402|409|429|546)/.test(m.text()) && problems.push(`${name}: ${m.text()} ${m.location().url}`));
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  let n = 0;
  const look = async (what: string) => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) problems.push(`${name}/${what}: ${wide}px too wide`);
    if (shots) await page.screenshot({ path: `${shots}/${name}-${String(++n).padStart(2, "0")}-${what}.png`, fullPage: true });
  };
  const press = (label: string | RegExp) => page.getByRole("button", { name: label }).first().click();
  const see = (text: string | RegExp) => page.getByText(text).first().waitFor();
  const to = (path: string) => page.goto(`${app.appUrl}/#/${path}`);
  const user = async () => page.evaluate(() => JSON.parse(Object.entries(localStorage).find(([k]) => k.includes("auth-token"))![1]).user.id as string);

  await page.goto(app.appUrl);
  await see("What this is");
  await look("welcome");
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
  // The host kills the first try for using too much CPU; the page has to get over that by itself.
  await page.route("**/functions/v1/ai", (route) => route.fulfill({ status: 546, json: { code: "WORKER_RESOURCE_LIMIT", message: "stopped" }, headers: { "access-control-allow-origin": "*" } }), { times: 1 });
  await press("Make it searchable");
  await page.getByText("Not searchable yet").waitFor({ state: "detached" });
  await to("transcripts");
  await see("3 of 3 on the Free plan");
  await look("transcripts");

  // Paid but locked: the message is lost, the person checks and gets the plan.
  await to("billing");
  await look("billing-free");
  await see("What you agree to");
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

  // Half a year goes by: one reminder. Then the way out, taken back, and the cooling-off refund of a new subscription.
  await press("Keep the subscription");
  await see(/Active, next payment/);
  await press("Let six months pass, card works");
  await page.getByText("Messages sent to the app:").waitFor({ timeout: 20_000 });
  await to("billing");
  await page.locator(".letters summary", { hasText: "Reminder: $9 will be taken" }).first().click();
  await see(/renews automatically/);
  await look("notices");
  await page.getByRole("link", { name: "Cancel subscription" }).click();
  await see("Stop the next payment");
  await look("cancel");
  await press("Cancel subscription");
  await see(/Cancelled\. Your subscription ends on/);
  await look("cancelled");
  await press("Keep my subscription after all");
  await see("Stop the next payment");
  await to("billing");
  await page.locator(".letters summary", { hasText: "subscription ends on" }).first().waitFor();
  await press("Manage billing");
  await press("Cancel right now");
  await see("Cancelled.");
  await to("billing");
  await press("Subscribe and pay $9 a month");
  await press("Pay with a pretend card");
  await see("The payment has arrived.");
  await to("billing/cancel");
  await see(/get \$9 back/);
  await look("cooling-off");
  await press("Cancel and get a refund");
  await see("Your subscription has ended. Nothing more will be taken.");
  await to("billing");
  await page.locator(".letters summary", { hasText: "subscription ended on" }).first().waitFor();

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
  await app.stack.sql.query("insert into public.admins values ($1)", [await user()]);
  await page.reload();
  await page.locator("table .linky").first().click();
  await page.locator(".story").waitFor();
  await look("admin");

  await to("account");
  const [mine] = await Promise.all([page.waitForEvent("download"), press("Download my data")]);
  assert.equal((JSON.parse(readFileSync(await mine.path(), "utf8")) as { transcripts: unknown[] }).transcripts.length, 3);
  await look("account");
  const id = await user();
  await page.getByLabel(/Type/).fill("delete my account");
  await press("Delete my account");
  await see("Your account and everything in it were deleted.");
  const left = await app.stack.sql.query("select (select count(*) from auth.users where id = $1)::int + (select count(*) from public.accounts where user_id = $1)::int n", [id]);
  assert.equal(left.rows[0].n, 0);
  await context.close();
  console.log(`ok   ${name}`);
}

/** Two answers that are easy to swallow: "no demo account right now" and "the deletion isn't finished yet". */
async function refusals() {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(8000);
  const start = () => page.getByRole("button", { name: "Try it with two sample interviews" }).click();
  await page.goto(app.appUrl);
  await app.stack.sql.query("update public.settings set signups_per_hour = 0");
  await start();
  await page.getByText("All new accounts for this hour are taken.").waitFor();
  await app.stack.sql.query("update public.settings set signups_per_hour = 30");
  await start();
  await page.getByLabel("Describe what was said").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "feeling lonely at work" }).click();
  await page.locator(".hit").first().waitFor();
  await page.route("**/functions/v1/account", (route) =>
    route.request().method() === "POST" ? route.fulfill({ json: { state: "in_progress" }, headers: { "access-control-allow-origin": app.appUrl } }) : route.continue());
  await page.goto(`${app.appUrl}/#/account`);
  await page.getByLabel(/Type/).fill("delete my account");
  await page.getByRole("button", { name: "Delete my account" }).click();
  await page.getByText("not everything is deleted yet").waitFor();
  assert.equal(await page.getByText("everything in it were deleted").count(), 0);
  // Signing in right after a deletion: the address still says "closing" and must not lead to "Nothing here".
  await page.unroute("**/functions/v1/account");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Email").fill("next@example.com");
  await page.getByLabel("Password").fill("a-long-password");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Nothing to search yet").waitFor();
  // With transcripts of their own the next person gets an empty search, not the last person's results.
  await page.getByRole("button", { name: "Use the samples" }).click();
  await page.getByLabel("Describe what was said").waitFor({ timeout: 20_000 });
  assert.equal(await page.locator(".hit").count(), 0);
  assert.equal(await page.getByLabel("Describe what was said").inputValue(), "");
  await page.context().close();
  console.log("ok   refusals");
}

try {
  await Promise.all([walk("desktop", 1280, 860), walk("phone", 390, 844)]);
  await refusals();
  const sweep = await handleSweep(new Request("http://local/", { method: "POST", headers: { "x-sweep-secret": "sweep_local" } }), app.deps);
  assert.equal(sweep.status, 200);
} catch (e) {
  problems.push(e instanceof Error ? e.message : String(e));
}
await browser.close();
await app.stop();
console.log(problems.length ? problems.join("\n") : "no console errors, nothing wider than the screen");
process.exit(problems.length ? 1 : 0);
