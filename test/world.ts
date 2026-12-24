// One person, one stack, one simulated Stripe: the setup the named tests share.
import { randomUUID } from "node:crypto";
import { signJwt, type Stack } from "../dev/stack.ts";
import { handleAccount } from "../functions-src/account.ts";
import { handleAi } from "../functions-src/ai.ts";
import { handleBilling } from "../functions-src/billing.ts";
import type { Deps } from "../functions-src/lib/types.ts";
import { handleSweep } from "../functions-src/sweep.ts";
import { handleWebhook } from "../functions-src/webhook.ts";
import { FakeStripe, type Sent, signed } from "./fake-stripe.ts";
import { makeDeps, SWEEP_SECRET, WEBHOOK_SECRET } from "./kit.ts";

let n = 0;
export async function world(stack: Stack) {
  const fake = new FakeStripe(`t${++n}x`);
  const deps = makeDeps(stack, fake.client());
  const email = `p${n}-${Date.now()}@example.com`;
  const { data, error } = await deps.db.auth.admin.createUser({ email, password: "sample-pass-1", email_confirm: true });
  if (error) throw error;
  const user = data.user.id;
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt({ sub: user, role: "authenticated", aud: "authenticated", email, iat: now, exp: now + 3600 }, stack.jwtSecret);
  const post = async (handler: (q: Request, d: Deps) => Promise<Response>, body: object, headers: Record<string, string> = {}, d = deps) => {
    const res = await handler(new Request("http://local/", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), d);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const one = async (q: string, args: unknown[] = [user]) => (await stack.sql.query(q, args)).rows[0];
  const w = {
    stack, fake, deps, user, email, token, one,
    ai: (body: object, d: Partial<Deps> = {}) => post(handleAi, { action: "search", key: randomUUID(), query: "leaving the job", ...body }, {}, { ...deps, ...d }),
    billing: (action: string) => post(handleBilling, { action }),
    remove: () => post(handleAccount, { action: "delete", confirm: "delete my account" }),
    sweep: (secret = SWEEP_SECRET) => post(handleSweep, {}, { "x-sweep-secret": secret }),
    async send(event: Sent, secret = WEBHOOK_SECRET, d = deps) {
      const { payload, signature } = signed(event, secret);
      return (await handleWebhook(new Request("http://local/", { method: "POST", headers: { "stripe-signature": signature }, body: payload }), d)).status;
    },
    /** Delivers everything Stripe has to say, once each, in order. */
    async deliver() {
      const codes: number[] = [];
      for (const e of fake.outbox.splice(0)) codes.push(await w.send(e));
      return codes;
    },
    loseMessages: () => void fake.outbox.splice(0),
    async pay(action: "subscribe" | "topup") {
      const { body } = await w.billing(action);
      fake.payCheckout(body.url.split("/").at(-1));
    },
    sub: () => [...fake.subs.values()].at(-1)!,
    payment: () => [...fake.intents.values()].at(-1)!,
    account: () => one("select * from public.accounts where user_id = $1"),
    grant: (kind: string) => one("select * from public.credit_grants where user_id = $1 and kind = $2 order by id desc limit 1", [user, kind]),
    grants: async (kind: string) => (await one("select count(*)::int n from public.credit_grants where user_id = $1 and kind = $2", [user, kind])).n as number,
    explain: async () => {
      const c = await stack.sql.connect();
      try {
        await c.query("begin");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user, role: "authenticated" })]);
        return (await c.query("select public.explain_account($1) e", [user])).rows[0].e as { now: string; todo: string | null; written_off_credits: number; history: { text: string }[] };
      } finally {
        await c.query("rollback");
        c.release();
      }
    },
  };
  return w;
}
export type World = Awaited<ReturnType<typeof world>>;
