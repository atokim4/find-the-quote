import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import type { Mail } from "./outbox.ts";

export type Cause = "webhook" | "sweep" | "person";

/** Everything a function needs from outside. The entries build it from Deno; the tests build it from Node. */
export interface Deps {
  db: SupabaseClient;
  stripe: Stripe;
  /** Set when there is no Stripe key: `stripe` then talks to our own books, and this delivers the messages Stripe would send. */
  simulated: { deliver(payload: string, signature: string): Promise<number> } | null;
  embed: (text: string) => Promise<number[]>;
  mail: Mail;
  /** Seconds, like Stripe's times. */
  now: () => number;
  env: { webhookSecret: string; sweepSecret: string; proPrice: string; topupPrice: string; appUrl: string; noticeRulesFrom: string };
}

/** Calls a database function and throws on error, so no result is ever ignored. */
export async function rpc<T>(db: SupabaseClient, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw new Error(`${name}: ${error.message}`);
  return data as T;
}
