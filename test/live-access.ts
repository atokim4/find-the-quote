// Two demo accounts on the public address: the second must get nowhere near the first one's data. Also one full-size batch, to see
// whether the hosted model stays inside the CPU limit. Usage: node test/live-access.ts https://PROJECT.supabase.co sb_publishable_…
const [url, key] = process.argv.slice(2) as [string, string];
let bad = 0;
const check = (what: string, ok: boolean, got?: unknown) => { if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : ` ${JSON.stringify(got)?.slice(0, 300)}`}`); };
const http = async (token: string, method: string, path: string, body?: object) => {
  const t0 = Date.now();
  const res = await fetch(`${url}${path}`, { method, headers: { apikey: key, ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", prefer: "return=representation" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, ms: Date.now() - t0 };
};
const person = async () => {
  const d = await http("", "POST", "/functions/v1/demo", { action: "start" });
  if (d.status !== 200) throw new Error(`demo ${d.status} ${JSON.stringify(d.body)}`);
  const s = await http("", "POST", "/auth/v1/token?grant_type=password", d.body);
  return { token: s.body.access_token as string, id: s.body.user.id as string };
};
const info = await http("", "POST", "/functions/v1/demo", { action: "info" });
check("payments are simulated", info.body?.payments === "simulated", info.body);
const [ann, bob] = [await person(), await person()];
const rest = (t: string, m: string, p: string, b?: object) => http(t, m, `/rest/v1/${p}`, b);
const long = "The night shift changed how I thought about the people around me, and about the river we all lived beside. ".repeat(7).slice(0, 695);
const added = await rest(ann.token, "POST", "rpc/add_transcript", { p_title: "Ann's interview", p_passages: Array.from({ length: 8 }, (_, i) => ({ speaker: "Ann", said_at: `00:0${i}`, body: `${i} ${long}`, asked: "a private question?", asked_by: "Host" })) });
const transcript = added.body as string;
check("Ann adds a transcript", added.status === 200, added);
const indexed = await http(ann.token, "POST", "/functions/v1/ai", { action: "index", transcript_id: transcript, batch: 0 });
check(`a full batch of 4 passages of the size the page makes is indexed (${indexed.ms} ms)`, indexed.status === 200, indexed);
const passage = (await rest(ann.token, "GET", "passages?select=id&limit=1")).body[0].id;
check("Ann saves a passage", (await rest(ann.token, "POST", "saved_passages?select=passage_id", { passage_id: passage, note: "mine" })).status === 201);

const tables = ["settings", "admins", "accounts", "credit_grants", "credit_uses", "daily_calls", "daily_calls_app", "stripe_events", "account_log", "deletions", "transcripts", "passages?select=id,user_id,body", "saved_passages", "signups", "simulated_objects", "demo_sources", "daily_steps"];
await Promise.all(tables.map(async (t) => {
  const [mine, nobody] = await Promise.all([rest(bob.token, "GET", t), rest("", "GET", t)]);
  check(`Bob sees nothing of Ann's in ${t}`, t === "settings" ? mine.status === 200 : mine.status === 403 || (mine.status === 200 && mine.body.every((r: any) => r.user_id === bob.id)), mine);
  check(`signed out: ${t} is closed`, nobody.status === 401, nobody);
}));
const refused: [string, Promise<{ status: number; body: any }>, number][] = [
  ["Bob makes himself Pro", rest(bob.token, "PATCH", `accounts?user_id=eq.${bob.id}`, { plan: "pro" }), 403],
  ["Bob grants himself credits", rest(bob.token, "POST", "credit_grants", { user_id: bob.id, kind: "topup", source: "x", amount: 999 }), 403],
  ["Bob makes himself admin", rest(bob.token, "POST", "admins", { user_id: bob.id }), 403],
  ["Bob changes the limits", rest(bob.token, "PATCH", "settings?only_row=eq.true", { free_credits: 9999 }), 403],
  ["Bob saves Ann's passage", rest(bob.token, "POST", "saved_passages", { passage_id: passage, note: "x" }), 403],
  ["Bob spends Ann's credits", rest(bob.token, "POST", "rpc/reserve_credit", { p_user: ann.id, p_key: "search:stolen-1", p_kind: "search", p_input_hash: "x" }), 403],
  ["Bob reads Ann's account story", rest(bob.token, "POST", "rpc/explain_account", { p_user: ann.id }), 403],
  ["Bob reads the admin list", rest(bob.token, "POST", "rpc/admin_accounts", {}), 403],
  ["Bob indexes Ann's transcript", http(bob.token, "POST", "/functions/v1/ai", { action: "index", transcript_id: transcript, batch: 0 }), 404],
];
for (const [what, asked, status] of refused) { const r = await asked; check(`${what}: ${status}`, r.status === status, r); }
const s = await http(bob.token, "POST", "/functions/v1/ai", { action: "search", key: crypto.randomUUID(), query: "night shift by the river" });
check("Bob's search finds nothing of Ann's", s.status === 200 && s.body.hits.length === 0, s);
const mine = await http(ann.token, "POST", "/functions/v1/ai", { action: "search", key: crypto.randomUUID(), query: "night shift by the river" });
check("Ann's own search finds it", mine.status === 200 && mine.body.hits.length > 0, mine);
const gone = await rest(bob.token, "DELETE", `transcripts?id=eq.${transcript}`);
check("Bob can't delete Ann's transcript", Array.isArray(gone.body) && gone.body.length === 0 && (await rest(ann.token, "GET", `transcripts?id=eq.${transcript}`)).body.length === 1, gone);
console.log(bad ? `${bad} failed` : "all passed");
process.exit(bad ? 1 : 0);
