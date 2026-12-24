// The bundled files in Deno the way the public site runs: no Stripe key, simulated payments. Needs DENO (path).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ok, startDeno } from "./start.ts";

const { stack, http, sweepSecret, stop } = await startDeno({});
assert.equal((await http("/functions/v1/demo", { action: "info" })).body.payments, "simulated");
const { body: login } = await http("/functions/v1/demo", { action: "start" });
const { body: session } = await http("/auth/v1/token?grant_type=password", login);
const me = { authorization: `Bearer ${session.access_token}` };
const id = session.user.id as string;
const account = async () => (await stack.sql.query("select plan, lock_reason from public.accounts where user_id = $1", [id])).rows[0];
const step = (body: object) => http("/functions/v1/simulated-stripe", { action: "do", ...body }, me);
const checkout = async (action: string) => new URL((await http("/functions/v1/billing", { action }, me)).body.url).hash.split("/").at(-1)!.split("?")[0]!;
ok("demo: throwaway account signs in");

const { body: transcript } = await http("/rest/v1/rpc/add_transcript", { p_title: "Sample", p_passages: [{ body: "She left the job in spring." }] }, me);
assert.equal((await http("/functions/v1/ai", { action: "index", transcript_id: transcript, batch: 0 }, me)).body.indexed, 1);
assert.equal((await http("/functions/v1/ai", { action: "search", key: randomUUID(), query: "leaving a job" }, me)).body.hits.length, 1);
ok("ai: index and search");

const paid = await step({ step: "pay", target: await checkout("subscribe") });
assert.ok(paid.body.messages.length > 0 && paid.body.messages.every((m: { answer: number }) => m.answer === 200), JSON.stringify(paid.body));
assert.equal((await account()).plan, "pro");
ok("simulated-stripe to stripe-webhook: signed messages between two functions, Pro");
await step({ step: "month_declined" });
assert.deepEqual(await account(), { plan: "free", lock_reason: "payment_failed" });
await step({ step: "card_replaced", lose: true });
assert.equal((await account()).plan, "free");
assert.equal((await http("/functions/v1/billing", { action: "refresh" }, me)).status, 200);
assert.equal((await account()).plan, "pro");
ok("declined card locks; new card with a lost message, repaired by the person's own check");

await step({ step: "cancel_now", lose: true });
await stack.sql.query("update public.accounts set checked_at = null where user_id = $1", [id]);
assert.equal((await http("/functions/v1/sweep", {}, { "x-sweep-secret": sweepSecret })).body.repaired, 1);
assert.equal((await account()).plan, "free");
ok("sweep: repairs a lost cancellation");
assert.equal((await http("/functions/v1/account", { action: "delete", confirm: "delete my account" }, me)).body.state, "deleted");
assert.equal(await account(), undefined);
ok("account: deleted");
await stop();
process.exit(0);
