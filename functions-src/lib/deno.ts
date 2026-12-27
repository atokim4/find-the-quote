// The only file that knows it runs on Supabase. Everything else gets what it needs passed in.
import { createClient } from "@supabase/supabase-js";
import Stripe from "stripe";
import { mailbox } from "./outbox.ts";
import { simulatedStripe } from "./simulated-stripe.ts";
import { isTestKey } from "./stripe.ts";
import type { Deps } from "./types.ts";
import { RULES_FROM } from "./uk-rules.ts";

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response>): void };
declare const Supabase: { ai: { Session: new (model: string) => { run(text: string, options: object): Promise<number[]> } } };

function need(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing secret ${name}: add it under Edge Functions > Secrets`);
  return value;
}

/** Newer projects hand out a set of secret keys as JSON, older ones a single service key. */
function serviceKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  return (keys && (JSON.parse(keys) as Record<string, string>).default) || need("SUPABASE_SERVICE_ROLE_KEY");
}

let deps: Deps | undefined;
let model: { run(text: string, options: object): Promise<number[]> } | undefined;

function build(): Deps {
  const db = createClient(need("SUPABASE_URL"), serviceKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const appUrl = need("APP_URL").replace(/\/$/, "");
  const key = Deno.env.get("STRIPE_SECRET_KEY")?.trim();
  if (key && !isTestKey(key)) throw new Error("STRIPE_SECRET_KEY is not a test key. This demo never takes real money.");
  return {
    db,
    stripe: key ? new Stripe(key, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 1, timeout: 15_000 }) : simulatedStripe(db, appUrl),
    simulated: key
      ? null
      : {
          deliver: async (payload, signature) =>
            (await fetch(`${need("SUPABASE_URL")}/functions/v1/stripe-webhook`, { method: "POST", headers: { "stripe-signature": signature }, body: payload })).status,
        },
    mail: mailbox(db),
    now: () => Math.floor(Date.now() / 1000),
    embed: async (text) => (model ??= new Supabase.ai.Session("gte-small")).run(text, { mean_pool: true, normalize: true }),
    env: {
      webhookSecret: need("STRIPE_WEBHOOK_SECRET"),
      sweepSecret: need("SWEEP_SECRET"),
      proPrice: key ? need("STRIPE_PRICE_PRO") : "price_simulated_pro",
      topupPrice: key ? need("STRIPE_PRICE_TOPUP") : "price_simulated_topup",
      appUrl,
      // The simulation lets months pass by moving the past back, so its contracts would soon look older than the rules.
      noticeRulesFrom: key ? RULES_FROM : "2000-01-01",
    },
  };
}

export const serve = (handler: (req: Request, deps: Deps) => Promise<Response>) =>
  Deno.serve(async (req) => {
    try {
      return await handler(req, (deps ??= build()));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "unknown error");
      return new Response(JSON.stringify({ error: "Something went wrong on our side." }), { status: 500, headers: { "content-type": "application/json" } });
    }
  });
