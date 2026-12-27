// Everything here goes over HTTP with a real login token, the way a curious person with the browser console would.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { handleAi } from "../functions-src/ai.ts";
import { startStack, type Stack } from "../dev/stack.ts";
import { type World, world } from "./world.ts";

let stack: Stack, ann: World, bob: World, transcript: string, passage: number;
const login = async (w: World) =>
  ((await (await fetch(`${stack.url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: stack.anonKey, "content-type": "application/json" }, body: JSON.stringify({ email: w.email, password: "sample-pass-1" }) })).json()) as { access_token: string }).access_token;
const as = async (token: string, method: string, path: string, body?: object) => {
  const res = await fetch(`${stack.url}/rest/v1/${path}`, { method, headers: { apikey: stack.anonKey, authorization: `Bearer ${token}`, "content-type": "application/json", prefer: "return=representation" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
let bobToken: string, annToken: string;

before(async () => {
  stack = await startStack();
  [ann, bob] = [await world(stack), await world(stack)];
  [annToken, bobToken] = [await login(ann), await login(bob)];
  transcript = (await as(annToken, "POST", "rpc/add_transcript", { p_title: "Ann's interview", p_passages: [{ speaker: "Ann", said_at: "00:01", body: "a private sentence", asked: "a private question?", asked_by: "Host" }] })).body;
  await ann.ai({ action: "index", transcript_id: transcript, batch: 0 });
  passage = (await as(annToken, "GET", "passages?select=id")).body[0].id;
  assert.equal((await as(annToken, "POST", "saved_passages?select=passage_id", { passage_id: passage, note: "mine" })).status, 201);
  await ann.pay("subscribe");
  await ann.deliver();
  await ann.billing("cancel");
  await stack.sql.query("insert into public.deletions (user_id, step) values (gen_random_uuid(), 'done')");
});
after(() => stack.stop());

const TABLES = ["accounts", "credit_grants", "credit_uses", "account_log", "transcripts", "passages?select=id,body", "saved_passages", "notices", "mailbox"];

test("Ann sees her own rows in every table a person may read", async () => {
  for (const t of TABLES) assert.ok((await as(annToken, "GET", t)).body.length > 0, t);
});

test("Bob sees none of Ann's rows in any table", async () => {
  const { rows } = await stack.sql.query("select tablename t from pg_tables where schemaname = 'public'");
  assert.equal(rows.length, 20, "a new table needs a line here");
  for (const { t } of rows) {
    const r = await as(bobToken, "GET", t === "passages" ? "passages?select=id,user_id,body,asked" : t);
    if (r.status === 200 && t !== "settings") assert.deepEqual(r.body.filter((x: { user_id: string }) => x.user_id !== bob.user), [], t);
    else if (t !== "settings") assert.equal(r.status, 403, t);
  }
});

test("signed out, every table is closed", async () => {
  const { rows } = await stack.sql.query("select tablename t from pg_tables where schemaname = 'public'");
  for (const { t } of rows) assert.equal((await as(stack.anonKey, "GET", t)).status, 401, t);
});

test("Bob can't write what the server owns, on his own account or Ann's", async () => {
  for (const who of [bob.user, ann.user]) {
    assert.equal((await as(bobToken, "PATCH", `accounts?user_id=eq.${who}`, { plan: "pro" })).status, 403);
    assert.equal((await as(bobToken, "POST", "credit_grants", { user_id: who, kind: "topup", source: "x", amount: 999 })).status, 403);
    assert.equal((await as(bobToken, "PATCH", `credit_grants?user_id=eq.${who}`, { spent: 0 })).status, 403);
    assert.equal((await as(bobToken, "POST", "admins", { user_id: who })).status, 403);
  }
  assert.equal((await as(bobToken, "PATCH", "settings", { free_credits: 9999 })).status, 403);
});

test("Bob can't delete Ann's transcript, or save, change or remove her passages", async () => {
  assert.deepEqual((await as(bobToken, "DELETE", `transcripts?id=eq.${transcript}`)).body, []);
  assert.equal((await as(bobToken, "POST", "saved_passages", { passage_id: passage, note: "stolen" })).status, 403);
  assert.deepEqual((await as(bobToken, "PATCH", `saved_passages?passage_id=eq.${passage}`, { note: "x" })).body, []);
  assert.deepEqual((await as(bobToken, "DELETE", `saved_passages?passage_id=eq.${passage}`)).body, []);
  assert.equal((await as(annToken, "GET", "saved_passages")).body[0].note, "mine");
});

test("a person may call exactly these database functions, and no others", async () => {
  const { rows } = await stack.sql.query(`select p.proname f, has_function_privilege('authenticated', p.oid, 'execute') person, has_function_privilege('anon', p.oid, 'execute') nobody
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
  assert.deepEqual(rows.filter((r) => r.person).map((r) => r.f).sort(), ["add_transcript", "admin_accounts", "explain_account", "export_my_data", "is_admin", "left_in", "my_credits"]);
  assert.deepEqual(rows.filter((r) => r.nobody), []);
});

test("Bob can't spend Ann's credits, search her text or index her transcript", async () => {
  assert.equal((await as(bobToken, "POST", "rpc/reserve_credit", { p_user: ann.user, p_key: "search:stolen-1", p_kind: "search", p_input_hash: "x" })).status, 403);
  assert.deepEqual((await bob.ai({ query: "a private sentence", transcript_id: transcript })).body.hits, []);
  assert.deepEqual((await bob.ai({ query: "a private sentence" })).body.hits, []);
  assert.equal((await bob.ai({ action: "index", transcript_id: transcript, batch: 0 })).status, 404);
});

test("the AI function refuses missing, made-up and expired logins", async () => {
  for (const authorization of ["", "Bearer nonsense", `Bearer ${stack.anonKey}`]) {
    const r = await handleAi(new Request("http://local/", { method: "POST", headers: { authorization }, body: JSON.stringify({ action: "search", key: randomUUID(), query: "hello there" }) }), bob.deps);
    assert.equal(r.status, 401, authorization.slice(0, 12));
  }
});

test("Bob can't read Ann's account story or the admin list; an admin can", async () => {
  assert.equal((await as(bobToken, "POST", "rpc/explain_account", { p_user: ann.user })).status, 403);
  assert.equal((await as(bobToken, "POST", "rpc/admin_accounts", {})).status, 403);
  assert.equal((await as(bobToken, "POST", "rpc/explain_account", { p_user: bob.user })).body.now, "Free: no subscription yet.");
  await stack.sql.query("insert into public.admins values ($1)", [ann.user]);
  assert.equal((await as(annToken, "POST", "rpc/explain_account", { p_user: bob.user })).status, 200);
  assert.ok((await as(annToken, "POST", "rpc/admin_accounts", {})).body.length >= 2);
});

test("the export holds everything of Ann's and nothing of Bob's", async () => {
  const { body } = await as(annToken, "POST", "rpc/export_my_data", {});
  assert.equal(body.transcripts[0].passages[0].body, "a private sentence");
  assert.equal(body.transcripts[0].passages[0].asked, "a private question?");
  assert.equal(body.saved[0].note, "mine");
  assert.ok(!JSON.stringify(body).includes(bob.user));
  assert.equal((await as(bobToken, "POST", "rpc/export_my_data", {})).body.transcripts.length, 0);
});

test("every table request the pages make is allowed and shaped as they expect", async () => {
  const get = async (path: string) => {
    const r = await as(annToken, "GET", path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  assert.equal((await get("transcripts?select=id,title,created_at,passages&order=created_at.desc"))[0].passages, 1);
  assert.equal((await get("credit_uses?select=request_key&kind=eq.index&status=eq.settled&order=created_at.desc&limit=1000"))[0].request_key, `index:${transcript}:0`);
  assert.equal((await get(`passages?select=id,position,speaker,said_at,body,asked,asked_by&transcript_id=eq.${transcript}&order=position`))[0].asked_by, "Host");
  assert.equal((await get("saved_passages?select=passage_id,note,created_at,passages(position,speaker,said_at,body,transcript_id,transcripts(title))&order=created_at.desc"))[0].passages.transcripts.title, "Ann's interview");
  assert.equal((await get("accounts?select=user_id,plan,lock_reason,stripe_customer_id,subscription_status,period_end,cancels_at,demo_until")).length, 1);
  assert.equal((await get("settings?select=free_credits,pro_credits,topup_credits,daily_calls_per_person"))[0].free_credits, 20);
  assert.equal((await as(annToken, "PATCH", `saved_passages?passage_id=eq.${passage}&select=note`, { note: "mine" })).status, 200);
  const minimal = await fetch(`${stack.url}/rest/v1/saved_passages`, { method: "POST", headers: { apikey: stack.anonKey, authorization: `Bearer ${bobToken}`, "content-type": "application/json", prefer: "return=minimal" }, body: JSON.stringify({ passage_id: passage, note: "" }) });
  assert.equal(minimal.status, 403, "the same request for someone else's passage is refused");
});
