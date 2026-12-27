// From what Stripe says about a subscription to the letters its owner is owed. The rules themselves are in uk-rules.ts.
import type { Seen } from "./stripe.ts";
import { addDays, daysBetween, type Day, initialCoolingOffEnds, londonDay, noticesOwed, type Payment, sendOn } from "./uk-rules.ts";

export type NoticeKind = "early_reminder" | "reminder" | "cooling_off" | "end";
export interface Facts {
  /** Moments in seconds. Kept together, because the simulated Stripe has to move them when it lets a month pass. */
  when: { at: number; next?: number; asked?: number };
  price: number;
  before: number | null; // the previous renewal payment, if there was one
  currency: string;
  every: string; // "every month"
  trial?: boolean;
  kept?: "nothing" | "used_days";
  /** The payment for the current period was declined. */
  unpaid?: boolean;
  /** An earlier reminder about this payment named this price. Set by plan_notices. */
  told?: number;
}
export interface Wanted {
  kind: NoticeKind;
  sub: string;
  send_at: number;
  section: string;
  facts: Facts;
}
export interface NoticeSettings {
  reminder_days: number;
  early_reminder_days: number;
  cooling_off_refund: "used_days" | "nothing";
}

const HOUR = 3600, DAY = 86_400;
const day = (s: number) => londonDay(s * 1000);
type Sub = Seen["subs"][number];
interface Real extends Payment {
  at: number;
}

/** Stripe counts months in UTC from the anchor; the 31st becomes the last day of a shorter month. */
function fromAnchor(anchor: number, unit: Sub["unit"], count: number, times: number): number {
  if (unit === "day" || unit === "week") return anchor + count * times * (unit === "week" ? 7 : 1) * DAY;
  const d = new Date(anchor * 1000);
  const months = d.getUTCMonth() + count * times * (unit === "year" ? 12 : 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), months + 1, 0)).getUTCDate();
  return Date.UTC(d.getUTCFullYear(), months, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1000;
}

const stopsAt = (s: Sub) => (s.ended_at && s.cancels_at ? Math.min(s.ended_at, s.cancels_at) : (s.ended_at ?? s.cancels_at));
/** The person ended it. A subscription that Stripe closed because no card worked is not that. */
const leftByChoice = (s: Sub) => s.asked !== null && s.why !== "payment_failed" && s.why !== "payment_disputed";

export const unpaid = (s: Sub) => s.status === "past_due" || s.status === "unpaid";
/** Up to when each subscription takes payments; null: open-ended. The database uses it to tell a missed reminder from one that was never needed. */
export const runsUntil = (seen: Seen): Record<string, number | null> => Object.fromEntries(seen.subs.filter((s) => s.status !== "paused").map((s) => [s.id, stopsAt(s)]));

/** Every period start we know from invoices, then the ones to come, 14 months ahead. Free trials are the only cheaper start this app can have. */
function payments(s: Sub, invoices: Seen["invoices"], now: number): Real[] {
  const paid = invoices.filter((i) => i.sub === s.id && i.starts !== null).sort((a, b) => a.starts! - b.starts!);
  const first = paid.find((i) => i.reason === "subscription_create");
  const list: Real[] = [{ at: s.start, day: day(s.start), price: first?.paid ?? 0 }];
  const add = (at: number, price: number) => {
    const last = list.at(-1)!;
    if (at - last.at < 12 * HOUR || day(at) === last.day) return;
    const afterTrial = s.trial_end !== null && Math.abs(at - s.trial_end) < HOUR;
    list.push({ at, day: day(at), price, rises: afterTrial, endsIntro: afterTrial });
  };
  // Stripe's list ends after 100 invoices. The older payments follow from the calendar: the six months are counted from them.
  const known = paid.find((i) => i.reason === "subscription_cycle")?.starts ?? s.period_start;
  if (known !== null && s.price > 0) for (let n = 0, at = s.anchor; at < known - 12 * HOUR; at = fromAnchor(s.anchor, s.unit, s.count, ++n)) add(at, s.price);
  for (const i of paid) if (i.reason === "subscription_cycle") add(i.starts!, i.paid);
  // A renewal that isn't paid yet is still owed. The free period is a "current period" at Stripe too, and need not start with the trial.
  if (s.period_start !== null && s.status !== "trialing" && s.period_start >= (s.trial_end ?? s.start) - HOUR) add(s.period_start, s.price);
  for (let n = 0, beyond = 0; beyond < 2; n++) {
    const at = fromAnchor(s.anchor, s.unit, s.count, n);
    if (at < (s.period_end ?? now) - HOUR) continue;
    add(at, s.price);
    if (at > now + 425 * DAY) beyond++;
  }
  return list;
}

export function wantedNotices(seen: Seen, now: number, rulesFrom: Day, set: NoticeSettings): Wanted[] {
  const out: Wanted[] = [];
  for (const s of seen.subs) {
    if (s.status.startsWith("incomplete") || day(s.start) < rulesFrom) continue;
    const list = payments(s, seen.invoices, now);
    const owed = noticesOwed({ made: list[0]!.day, payments: list });
    const stop = stopsAt(s);
    const base = { currency: s.currency, every: s.count === 1 ? `every ${s.unit}` : `every ${s.count} ${s.unit}s` };
    const facts = (i: number): Facts => {
      const p = list[i]!, earlier = list.slice(1, i).findLast((x) => x.price > 0);
      return { ...base, when: { at: p.at, next: list[i + 1]!.at }, price: p.price, before: earlier?.price ?? (list[0]!.price > 0 ? list[0]!.price : null), trial: p.endsIntro };
    };
    const isPaid = (at: number) => seen.invoices.some((x) => x.sub === s.id && x.starts !== null && Math.abs(x.starts - at) < 12 * HOUR);
    const forAYear = s.unit === "year" || (s.unit === "month" && s.count >= 12);
    const happens = (at: number) => stop === null || at < stop - 60;
    // Paused at Stripe means that nothing is being charged.
    for (const r of s.status === "paused" ? [] : owed.reminders) {
      const i = list.findIndex((p) => p.day === r.payment);
      const p = list[i]!;
      if (p.at <= now || !happens(p.at) || i === list.length - 1) continue;
      const send = (days: number, early: boolean) => {
        const ahead = daysBetween(sendOn(list[i - 1]!.day, p.day, days, early), p.day) * DAY;
        return p.at - (ahead || Math.floor((p.at - list[i - 1]!.at) / 2)); // a free day: halfway through it
      };
      out.push({ kind: "reminder", sub: s.id, send_at: send(set.reminder_days, false), section: "4.4", facts: facts(i) });
      // By the clock of a yearly plan too: around midnight a change of the clocks can make the London dates 364 days apart.
      if (r.earlier || forAYear) out.push({ kind: "early_reminder", sub: s.id, send_at: send(set.early_reminder_days, true), section: "4.4.2", facts: facts(i) });
    }
    for (const c of s.status === "paused" ? [] : owed.coolingOff) {
      const i = list.findIndex((p) => p.day === c.first);
      const p = list[i]!;
      // Only once Stripe has really started the new period, and only while there is something left to cancel. Never sent: 6.4 keeps
      // the right open for up to a year longer, so a late notice is still owed.
      if (p.at > now || (s.period_start ?? 0) < p.at - HOUR || !happens(p.at) || s.ended_at !== null || now > p.at + 379 * DAY) continue;
      out.push({ kind: "cooling_off", sub: s.id, send_at: p.at, section: "6.4", facts: { ...facts(i), kept: set.cooling_off_refund, unpaid: !isPaid(p.at) } });
    }
    if (leftByChoice(s) && stop !== null) {
      const atOnce = s.ended_at !== null && s.cancels_at === null;
      out.push({ kind: "end", sub: s.id, send_at: s.asked!, section: "4.6", facts: { ...base, when: { at: stop, asked: atOnce ? stop : s.asked! }, price: s.price, before: null, unpaid: unpaid(s) } });
    }
  }
  return out;
}

export interface Window {
  /** initial: right after the contract (6.1). renewal: after a trial or a renewal for a year (6.3). */
  which: "initial" | "renewal";
  from: number;
  last: Day;
}
/** The cooling-off period the person is in right now, if any. A notice that went out late moves the end (6.4). */
export function coolingOffNow(seen: Seen, now: number, rulesFrom: Day, sent: { about: Day; sent_at: number }[]): { sub: Sub; window: Window } | null {
  const today = day(now);
  for (const s of seen.subs) {
    if (!["active", "trialing", "past_due"].includes(s.status) || s.ended_at !== null || day(s.start) < rulesFrom) continue;
    // The first 14 days go first, also when a short trial ended inside them: they give everything back.
    const last = initialCoolingOffEnds(day(s.start));
    if (today <= last) return { sub: s, window: { which: "initial", from: s.start, last } };
    const list = payments(s, seen.invoices, now);
    const owed = noticesOwed({ made: list[0]!.day, payments: list });
    for (const c of owed.coolingOff.toReversed()) {
      const p = list.find((x) => x.day === c.first)!;
      if (p.at > now) continue;
      const notice = sent.find((n) => n.about === c.first);
      const last = notice ? coolingOffEnds(p.at, notice.sent_at) : addDays(c.last, 365);
      if (today <= last) return { sub: s, window: { which: "renewal", from: p.at, last } };
    }
  }
  return null;
}
/** 14 days after the renewal, or after the notice when that came later. */
export const coolingOffEnds = (renewedAt: number, sentAt: number): Day => addDays(day(Math.max(renewedAt, sentAt)), 14);

// ---- the letters ----
const LONG = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" });
const TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
const long = (s: number) => LONG.format(s * 1000);
const longDay = (d: Day) => LONG.format(Date.parse(`${d}T12:00:00Z`));
export const money = (amount: number, currency: string) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: amount % 100 ? 2 : 0 }).format(amount / 100);

export const NOTICE_TITLE: Record<NoticeKind, string> = { early_reminder: "Early reminder", reminder: "Payment reminder", cooling_off: "Right to cancel", end: "End of subscription" };

/** What Annex C, 6.4 and 4.6 list, first things first. Nothing else goes into the message. */
export function letter(kind: NoticeKind, f: Facts, sentAt: number, cancelUrl: string): { subject: string; text: string } {
  const pays = money(f.price, f.currency), at = long(f.when.at), name = "Find the quote Pro";
  if (kind === "end") {
    const now = f.when.asked === f.when.at;
    return {
      subject: `Your ${name} subscription ${now ? "ended" : "ends"} on ${at}`,
      text: [
        `You cancelled your ${name} subscription. ${now ? `It ended on ${at}.` : `It ends on ${at} at ${TIME.format(f.when.at * 1000)}${f.unpaid ? "" : ", and you can use Pro until then"}.`}`,
        f.unpaid && !now
          ? "Your last payment was declined, so Pro is paused. That payment is still open and may be tried again. No payment will be taken for any time after that."
          : "No further subscription payment will be taken.",
      ].join("\n\n"),
    };
  }
  if (kind === "cooling_off") {
    const first = long(f.when.at), last = longDay(coolingOffEnds(f.when.at, sentAt));
    const late = coolingOffEnds(f.when.at, sentAt) > addDays(day(f.when.at), 14);
    return {
      subject: `You can cancel ${name} until ${last} and get money back`,
      text: [
        `Your ${name} subscription is continuing. ${f.trial ? "The free period ended" : "It renewed"} on ${first}.`,
        `You have a 14-day cooling-off period. It began on ${first} and ends on ${last}. Until then you can cancel without a reason and without a penalty.${late ? " We sent this notice late, so your period has been extended." : ""}`,
        `How: open ${cancelUrl} and press "Cancel and get a refund".`,
        `What happens then: the subscription ends at once. ${f.unpaid ? `Your payment of ${pays} has not gone through, so there is nothing to refund yet. If it goes through before you cancel, we refund ` : "We refund "}${f.kept === "nothing" ? `the whole ${pays}.` : `the payment of ${pays}, less a share for each day from the renewal to the day you cancel, because you could use the service on those days.`} The refund goes to the card you paid with. There are no goods to return.`,
      ].join("\n\n"),
    };
  }
  const rise = f.before !== null && f.price > f.before;
  return {
    subject: `Reminder: ${pays} will be taken for ${name} on ${at}`,
    text: [
      `Your ${name} subscription renews automatically. ${pays} will be taken on ${at} unless you cancel before then.`,
      ...(f.told === undefined ? [] : [`This replaces our earlier reminder, which said ${money(f.told, f.currency)}. The price has changed since.`]),
      f.trial ? "This is the first payment after your free period."
        : f.before === null ? "This is the first renewal payment."
        : rise ? `The previous payment was ${money(f.before, f.currency)}, so this one is ${money(f.price - f.before, f.currency)} higher.`
        : f.price === f.before ? `The previous payment was also ${pays}.` : `The previous payment was ${money(f.before, f.currency)}.`,
      `After that you pay at least ${pays} ${f.every}. The next payment is on ${long(f.when.next!)}. If you don't cancel before ${at}, the least you will pay in total from then on is ${pays}, because you can cancel before every payment.`,
      `To stop it, open ${cancelUrl} and press "Cancel subscription" before ${at} at ${TIME.format(f.when.at * 1000)}. You need no email and no call.`,
    ].join("\n\n"),
  };
}
