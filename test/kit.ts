// Shared helpers: seeded random numbers, crashes, and the functions wired to a local stack.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import type { Stack } from "../dev/stack.ts";
import { mailbox } from "../functions-src/lib/outbox.ts";
import type { Deps } from "../functions-src/lib/types.ts";

export const WEBHOOK_SECRET = "whsec_test_only";
export const SWEEP_SECRET = "sweep_test_only";

export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p: number) => next() < p, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}
export type Rng = ReturnType<typeof rng>;

export const fakeEmbed = async (text: string) => {
  const v = Array.from({ length: 384 }, (_, i) => Math.sin(i + 1 + text.length * 7 + text.charCodeAt(i % text.length)));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

export const makeDeps = (stack: Stack, stripe: Stripe, over: Partial<Deps> = {}): Deps => {
  const db = createClient(stack.url, stack.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    db,
    stripe,
    mail: mailbox(db),
    now: () => Math.floor(Date.now() / 1000),
    simulated: null,
    embed: fakeEmbed,
    env: { webhookSecret: WEBHOOK_SECRET, sweepSecret: SWEEP_SECRET, proPrice: "price_pro", topupPrice: "price_topup", appUrl: "http://localhost:5173", noticeRulesFrom: "2000-01-01" },
    ...over,
  };
};

/** The process dies: nothing after this line runs, and the caller only sees a dropped connection. */
export class Dropped extends Error {}
export function crashable<T>(run: (die: () => Promise<never>) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const die = () => {
      reject(new Dropped("connection dropped"));
      return new Promise<never>(() => {});
    };
    run(die).then(resolve, reject);
  });
}

/** Database client whose function calls may be the last thing the process does. */
export function mortalDb(db: SupabaseClient, die: () => Promise<never>, when: (name: string, moment: "before" | "after") => boolean): SupabaseClient {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "rpc") {
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return async (name: string, args: Record<string, unknown>) => {
        if (when(name, "before")) return die();
        const answer = await target.rpc(name, args);
        if (when(name, "after")) return die();
        return answer;
      };
    },
  });
}

export async function newPerson(stack: Stack, email: string) {
  const { rows } = await stack.sql.query("insert into auth.users (id, email, aud, role) values (gen_random_uuid(), $1, 'authenticated', 'authenticated') returning id", [email]);
  return rows[0].id as string;
}
