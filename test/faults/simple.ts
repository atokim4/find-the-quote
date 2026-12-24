// The version most tutorials build: the webhook writes the plan straight from the message it got,
// and the AI endpoint reads the credits, calls the AI, then writes credits - 1.
import type pg from "pg";
import type Stripe from "stripe";
import { WEBHOOK_SECRET } from "../kit.ts";

type Crash = (point: string) => Promise<void>;

export const SIMPLE_SQL = `create schema simple;
  create table simple.accounts (user_id uuid primary key, customer text, plan text not null default 'free', credits int not null default 20, granted int not null default 20);`;

export async function simpleWebhook(sql: pg.Pool, stripe: Stripe, payload: string, signature: string, crash: Crash): Promise<number> {
  const event = await stripe.webhooks.constructEventAsync(payload, signature, WEBHOOK_SECRET);
  const o = event.data.object as any;
  const by = o.customer as string;
  const plan = (p: string) => sql.query("update simple.accounts set plan = $2 where customer = $1", [by, p]);
  const add = (n: number) => sql.query("update simple.accounts set credits = credits + $2, granted = granted + $2 where customer = $1", [by, n]);
  await crash("webhook:start");
  switch (event.type as string) {
    case "checkout.session.completed":
      if (o.mode === "subscription") await plan("pro"), await add(500);
      else await add(200);
      break;
    case "invoice.paid":
      if (o.billing_reason === "subscription_cycle") await plan("pro"), await add(500);
      break;
    case "invoice.payment_failed":
      await plan("free");
      break;
    case "customer.subscription.updated":
      await plan(o.status === "active" ? "pro" : "free");
      break;
    case "customer.subscription.deleted":
      await plan("free");
      break;
    case "charge.refunded":
      if (o.amount_refunded >= o.amount && o.amount === 900) await plan("free");
      break;
  }
  await crash("webhook:end");
  return 200;
}

export async function simpleSearch(sql: pg.Pool, userId: string, embed: () => Promise<unknown>, crash: Crash): Promise<number> {
  const { rows } = await sql.query("select credits from simple.accounts where user_id = $1", [userId]);
  if (rows[0].credits < 1) return 402;
  await crash("ai:before-call");
  try {
    await embed();
  } catch {
    return 502;
  }
  await crash("ai:after-call");
  await sql.query("update simple.accounts set credits = $2 where user_id = $1", [userId, rows[0].credits - 1]);
  await crash("ai:after-charge");
  return 200;
}
