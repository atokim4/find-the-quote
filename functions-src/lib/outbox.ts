// Sends what is due, each notice once. A notice is claimed in the database, handed to the mail interface under its own id,
// and only then marked as sent. If the process dies in between, the next run hands it over again under the same id, and the
// mail interface keeps the first one. A real provider has to offer the same (an idempotency key); without it a crash at the
// wrong moment means a second email.
import { type Facts, letter, type NoticeKind } from "./notices.ts";
import { type Deps, rpc } from "./types.ts";

export interface Mail {
  /** Accepting the same id twice must send one message. Answers with the moment (in seconds) the message was accepted the first time. */
  send(message: { id: string; userId: string; subject: string; text: string; at: number }): Promise<number>;
}
interface Claimed {
  id: string;
  attempt: number;
  kind: NoticeKind;
  facts: Facts;
}

/** The demo has no mail provider and no addresses: a message lands in the person's own list inside the app. */
export const mailbox = (db: Deps["db"]): Mail => ({
  async send(m) {
    const { error } = await db.from("mailbox").upsert({ id: m.id, user_id: m.userId, subject: m.subject, body: m.text, sent_at: new Date(m.at * 1000).toISOString() }, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
    const kept = await db.from("mailbox").select("sent_at").eq("id", m.id).single();
    if (kept.error) throw new Error(kept.error.message);
    return Date.parse(kept.data.sent_at) / 1000;
  },
});

export const cancelUrl = (deps: Deps) => `${deps.env.appUrl}/#/billing/cancel`;

/** Call it right after syncAccount: only a fresh look at Stripe knows whether a reminder is still true. */
export async function sendDue(deps: Deps, userId: string, now = deps.now()): Promise<number> {
  let sent = 0;
  for (;;) {
    const [n] = await rpc<Claimed[]>(deps.db, "claim_notice", { p_user: userId, p_now: now });
    if (!n) return sent;
    // Dated by this try. If an earlier one got through after all, the mail interface kept that one and answers with its date.
    const { subject, text } = letter(n.kind, n.facts, now, cancelUrl(deps));
    const accepted = await deps.mail.send({ id: n.id, userId, subject, text, at: now });
    if (await rpc<boolean>(deps.db, "finish_notice", { p_id: n.id, p_attempt: n.attempt, p_sent: accepted })) sent++;
  }
}
