import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { startStack, type Stack } from "../dev/stack.ts";
import { world } from "./world.ts";

let stack: Stack;
before(async () => void (stack = await startStack()));
after(() => stack.stop());
const cut = (user: string, left: number) => stack.sql.query("update public.credit_grants set amount = spent + held + revoked + $2 where user_id = $1", [user, left]);

test("30 calls at once with 5 credits: 5 answers, 25 refusals", async () => {
  const w = await world(stack);
  await w.ai({});
  await cut(w.user, 5);
  const all = await Promise.all(Array.from({ length: 30 }, () => w.ai({})));
  assert.equal(all.filter((r) => r.status === 200).length, 5);
  assert.equal(all.filter((r) => r.body.code === "no_credits").length, 25);
});

test("the last credit can't be held twice, and the loser gets a clear answer", async () => {
  const w = await world(stack);
  await w.pay("subscribe"); // on Free, adding the monthly credits already makes tabs queue; on Pro only the lock does
  await w.deliver();
  await cut(w.user, 1);
  const [a, b] = [await stack.sql.connect(), await stack.sql.connect()];
  const hold = "select public.reserve_credit($1, $2, 'search', 'x') r";
  try {
    await a.query("begin");
    assert.equal((await a.query(hold, [w.user, "search:tab-one"])).rows[0].r.state, "go");
    const second = b.query(hold, [w.user, "search:tab-two"]).then((r) => r.rows[0].r, (e) => e.message);
    await new Promise((r) => setTimeout(r, 100)); // the second tab is now waiting for the first
    await a.query("commit");
    assert.deepEqual(await second, { state: "refused", why: "no_credits" });
  } finally {
    a.release();
    b.release();
  }
});

test("the same request sent twice costs one credit and gives the same answer", async () => {
  const w = await world(stack);
  const key = randomUUID();
  const a = await w.ai({ key });
  const b = await w.ai({ key });
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(a.body, b.body);
  assert.equal((await w.grant("free")).spent, 1);
});

test("a second tab with the same request waits instead of paying", async () => {
  const w = await world(stack);
  const key = randomUUID();
  let calls = 0;
  const embed = async (t: string) => (calls++, await new Promise((r) => setTimeout(r, 60)), w.deps.embed(t));
  const both = await Promise.all([w.ai({ key }, { embed }), w.ai({ key }, { embed })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(calls, 1);
});

test("a request key can't be reused for a different search", async () => {
  const w = await world(stack);
  const key = randomUUID();
  await w.ai({ key, query: "first question" });
  assert.equal((await w.ai({ key, query: "another question" })).body.code, "key_reused");
});

test("a failed AI call gives the credit back", async () => {
  const w = await world(stack);
  const r = await w.ai({}, { embed: async () => { throw new Error("model down"); } });
  assert.equal(r.status, 502);
  assert.deepEqual([(await w.grant("free")).spent, (await w.grant("free")).held], [0, 0]);
});

test("a crash during the call gives the credit back later", async () => {
  const w = await world(stack);
  await stack.sql.query("select public.reserve_credit($1, 'search:crashed-1', 'search', 'x')", [w.user]);
  assert.equal((await w.grant("free")).held, 1);
  await stack.sql.query("update public.credit_uses set held_until = now() - interval '1 second' where user_id = $1", [w.user]);
  await w.sweep();
  assert.equal((await w.grant("free")).held, 0);
});

test("an answer that comes after the credit went back is not handed out", async () => {
  const w = await world(stack);
  const embed = async (t: string) => {
    await stack.sql.query("update public.credit_uses set held_until = now() - interval '1 second' where user_id = $1", [w.user]);
    await stack.sql.query("select public.return_lost_holds($1)", [w.user]);
    return w.deps.embed(t);
  };
  const r = await w.ai({}, { embed });
  assert.equal(r.body.code, "too_slow");
  assert.equal(r.body.hits, undefined);
});

test("a slow first try can't finish the second try's credit", async () => {
  const w = await world(stack);
  const reserve = async () => (await w.one("select public.reserve_credit($1, 'search:slow-one', 'search', 'x') r")).r;
  const first = await reserve();
  await stack.sql.query("update public.credit_uses set held_until = now() - interval '1 second' where user_id = $1", [w.user]);
  const second = await reserve();
  assert.equal(second.attempt, 2);
  assert.equal((await w.one("select public.settle_use($1, $2, '[]') ok", [first.use_id, first.attempt])).ok, false);
  assert.equal((await w.one("select public.settle_use($1, $2, '[]') ok", [second.use_id, second.attempt])).ok, true);
});

test("daily limit per person", async () => {
  const w = await world(stack);
  await w.ai({});
  await stack.sql.query("update public.daily_calls set calls = 200 where user_id = $1", [w.user]);
  assert.equal((await w.ai({})).body.code, "daily_limit");
});

test("daily limit for the whole app stops everybody", async () => {
  const [a, b] = [await world(stack), await world(stack)];
  await a.ai({});
  const { calls } = await a.one("select calls from public.daily_calls_app order by day desc limit 1", []);
  await stack.sql.query("update public.settings set daily_calls_whole_app = $1", [calls]);
  try {
    assert.equal((await b.ai({})).body.code, "app_limit");
  } finally {
    await stack.sql.query("update public.settings set daily_calls_whole_app = 100000");
  }
});

test("credits that expire are used before bought ones", async () => {
  const w = await world(stack);
  await w.pay("topup");
  await w.deliver();
  await w.ai({});
  assert.deepEqual([(await w.grant("free")).spent, (await w.grant("topup")).spent], [1, 0]);
});

test("indexing stores vectors, search finds the passage, a repeat of the same part is free", async () => {
  const w = await world(stack);
  const id = randomUUID();
  await stack.sql.query("insert into public.transcripts (id, user_id, title, passages, bytes) values ($1, $2, 'Sample', 10, 100)", [id, w.user]);
  await stack.sql.query("insert into public.passages (transcript_id, user_id, position, body) select $1, $2, i, 'passage number ' || i from generate_series(1, 10) i", [id, w.user]);
  assert.equal((await w.ai({ action: "index", transcript_id: id, batch: 0 })).body.indexed, 4);
  assert.equal((await w.ai({ action: "index", transcript_id: id, batch: 0 })).status, 200);
  assert.equal((await w.ai({ action: "index", transcript_id: id, batch: 1 })).body.indexed, 4);
  assert.equal((await w.ai({ action: "index", transcript_id: id, batch: 2 })).body.indexed, 2);
  assert.equal((await w.grant("free")).spent, 3);
  const { body } = await w.ai({ query: "passage number 7", transcript_id: id });
  assert.equal(body.hits[0].body, "passage number 7");
});
