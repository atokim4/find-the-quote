import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { creditsFor } from "./parse.ts";

export interface Config {
  supabaseUrl: string;
  publishableKey: string;
  sourceUrl?: string;
}
export class Problem extends Error {
  readonly code: string;
  constructor(message: string, code = "") {
    super(message);
    this.code = code;
  }
}
const OFFLINE = "No answer from the server. Check your connection and try again.";

let config: Config;
export let db: SupabaseClient;
export let sourceUrl: string | undefined;

/** The address and the public key sit in config.json next to the page, so the same build works for any project. */
export async function connect(): Promise<void> {
  const res = await fetch("./config.json", { cache: "no-cache" });
  config = (await res.json()) as Config;
  if (!config.supabaseUrl || !config.publishableKey) throw new Error("config.json is not filled in");
  sourceUrl = config.sourceUrl;
  db = createClient(config.supabaseUrl, config.publishableKey);
}

/** Calls one of our server functions. Every refusal comes back as a sentence we can show. */
export async function call<T>(name: "ai" | "billing" | "account" | "demo" | "simulated-stripe", body: object): Promise<T> {
  const token = (await db.auth.getSession()).data.session?.access_token;
  let res: Response;
  try {
    res = await fetch(`${config.supabaseUrl}/functions/v1/${name}`, {
      method: "POST",
      headers: { apikey: config.publishableKey, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Problem(OFFLINE, "offline");
  }
  const answer = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!res.ok || !answer) throw new Problem(answer?.error ?? "The server didn't answer properly. Try again in a moment.", answer?.code ?? "server");
  return answer;
}

/** Unwraps a table or rpc request; database refusals written for people (P0001) are shown as they are. */
export async function ask<T>(request: PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>): Promise<T> {
  const { data, error } = await request;
  if (!error) return data as T;
  if (error.code === "P0001") throw new Problem(error.message, "refused");
  throw new Problem(/fetch/i.test(error.message) ? OFFLINE : "That didn't work. Reload the page and try again.", error.code);
}

export interface Account {
  user_id: string;
  plan: "free" | "pro";
  lock_reason: "payment_failed" | "refunded" | "ended" | "not_paid_yet" | null;
  stripe_customer_id: string | null;
  subscription_status: string | null;
  period_end: string | null;
  cancels_at: string | null;
  demo_until: string | null;
}
export interface Settings {
  free_credits: number;
  pro_credits: number;
  topup_credits: number;
  daily_calls_per_person: number;
  reminder_days: number;
  cooling_off_refund: "used_days" | "nothing";
}
/** A letter the app sent. In this demo it lands here and nowhere else. */
export interface Letter {
  id: string;
  subject: string;
  body: string;
  sent_at: string;
}
export interface Planned {
  kind: "early_reminder" | "reminder" | "cooling_off" | "end";
  about: string;
  send_at: string;
}
export interface Offer {
  cooling_off: { which: "initial" | "renewal"; last: string; refund: number; currency: string } | null;
}
export interface Credit {
  kind: "free" | "pro" | "topup";
  left_over: number;
  total: number;
  expires_at: string | null;
}
export interface Story {
  now: string;
  todo: string | null;
  written_off_credits: number;
  last_checked: string | null;
  history: { at: string; text: string }[];
}
export interface Hit {
  id: number;
  transcript_id: string;
  title: string;
  position: number;
  passages: number;
  speaker: string | null;
  said_at: string | null;
  body: string;
  asked: string | null;
  asked_by: string | null;
  score: number;
}
export interface Me {
  account: Account;
  settings: Settings;
  credits: Credit[];
  left: number;
  admin: boolean;
}

export async function loadMe(): Promise<Me | null> {
  const [account, settings, credits, admin] = await Promise.all([
    ask<Account | null>(db.from("accounts").select("user_id, plan, lock_reason, stripe_customer_id, subscription_status, period_end, cancels_at, demo_until").maybeSingle()),
    ask<Settings>(db.from("settings").select("free_credits, pro_credits, topup_credits, daily_calls_per_person, reminder_days, cooling_off_refund").single()),
    ask<Credit[]>(db.rpc("my_credits")),
    ask<boolean>(db.rpc("is_admin")),
  ]);
  if (!account) return null;
  // The month's free credits are written down at the first use. Until then they are simply all there.
  if (account.plan === "free" && !credits.some((c) => c.kind === "free")) {
    const now = new Date();
    credits.unshift({ kind: "free", left_over: settings.free_credits, total: settings.free_credits, expires_at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1)).toISOString() });
  }
  return { account, settings, credits, left: credits.reduce((sum, c) => sum + c.left_over, 0), admin };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Our own earlier try isn't finished, or the host stopped it for using too much CPU. Its credit is free again after 30 s at most. */
const TRY_AGAIN = new Set(["busy", "WORKER_RESOURCE_LIMIT"]);

/** Sends one AI request. Asking again with the same key is safe: it can only be paid for once. */
export async function callAi<T>(body: object): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await call<T>("ai", body);
    } catch (e) {
      if (!(e instanceof Problem) || !TRY_AGAIN.has(e.code) || i === 12) throw e;
      await wait(1000 + i * 500);
    }
  }
}

/** Which parts of which transcript are searchable already. */
export async function indexedParts(): Promise<Map<string, Set<number>>> {
  const rows = await ask<{ request_key: string }[]>(db.from("credit_uses").select("request_key").eq("kind", "index").eq("status", "settled").order("created_at", { ascending: false }).limit(1000));
  const parts = new Map<string, Set<number>>();
  for (const { request_key } of rows) {
    const [, transcript, part] = request_key.split(":");
    if (transcript && part) parts.set(transcript, (parts.get(transcript) ?? new Set()).add(Number(part)));
  }
  return parts;
}

/** Four passages per request and credit. Parts that are done are skipped; stopping halfway loses nothing. */
export async function makeSearchable(transcript: string, passages: number, done: Set<number>, onPart: (done: number, of: number) => void): Promise<void> {
  const parts = creditsFor(passages);
  let ready = done.size;
  onPart(ready, parts);
  for (let batch = 0; batch < parts; batch++) {
    if (done.has(batch)) continue;
    await callAi({ action: "index", transcript_id: transcript, batch });
    onPart(++ready, parts);
  }
}
