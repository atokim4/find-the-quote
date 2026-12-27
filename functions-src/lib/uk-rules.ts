// Which notices the UK subscription rules ask for, and about which payment. Pure: dates in, dates out.
// Source: "Subscription contracts" guidance, gov.uk, December 2026; the numbers in brackets are its sections.
// This is one developer's reading of that text, tested against it. It is not legal advice.

export type Day = string; // YYYY-MM-DD, always the date in London
export type Unit = "day" | "week" | "month" | "year";
export interface Span {
  unit: Unit;
  count: number;
}

const LONDON = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
export const londonDay = (at: number | Date): Day => LONDON.format(at);

const utc = (d: Day) => Date.parse(`${d}T00:00:00Z`);
const iso = (ms: number): Day => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: Day, n: number): Day => iso(utc(d) + n * 86_400_000);
export const daysBetween = (a: Day, b: Day) => Math.round((utc(b) - utc(a)) / 86_400_000);
/** Same day of the month, or the month's last day when it has no such day. */
export function addMonths(d: Day, n: number): Day {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return iso(Date.UTC(y, m - 1 + n, Math.min(day, last)));
}
export const addSpan = (d: Day, s: Span, times = 1): Day =>
  s.unit === "day" || s.unit === "week" ? addDays(d, s.count * times * (s.unit === "week" ? 7 : 1)) : addMonths(d, s.count * times * (s.unit === "year" ? 12 : 1));

/** Last day of a period of n months that begins with `first`: 1 March for six months ends on 31 August, 31 August on 28 February. */
function lastDay(first: Day, months: number): Day {
  const same = addMonths(first, months);
  return same.slice(8) === first.slice(8) ? addDays(same, -1) : same;
}

export interface Payment {
  day: Day;
  price: number;
  /** Still at the starting price of a cheaper beginning: no reminder of its own (4.4.1 c, scenario 4). */
  quiet?: boolean;
  /** First payment above that starting price: always needs a reminder (4.4.1 c). */
  rises?: boolean;
  /** First payment after the free or cheaper time is over: starts a renewal cooling-off period (6.3). */
  endsIntro?: boolean;
}
export interface Schedule {
  /** Day the contract was made. */
  made: Day;
  /** Start of every contract period, the first one included, in order. Give one more than you want answers for. */
  payments: Payment[];
  /** Last day of a contract with a fixed total length. */
  lastDay?: Day | null;
}
export interface Owed {
  reminders: { payment: Day; earlier: boolean }[];
  coolingOff: { first: Day; last: Day }[];
}

/** The rules cover contracts made on or after this day (2). */
export const RULES_FROM: Day = "2027-01-01";
export const initialCoolingOffEnds = (made: Day) => addDays(made, 14); // 6.1, no goods

export function noticesOwed(s: Schedule): Owed {
  const renewals = s.payments.map((p, i) => ({ ...p, next: s.payments[i + 1]?.day ?? (s.lastDay ? addDays(s.lastDay, 1) : null) })).filter((p, i) => i > 0 && p.price > 0);

  // 4.4.1: the last payment within six months, counted from the day after the contract or after the last payment that needed
  // a reminder; if there is none in that time, the first one after it.
  const loud = renewals.filter((p) => !p.quiet);
  const needed: typeof renewals = [];
  for (let since = s.made; ; ) {
    const later = loud.filter((p) => p.day > since);
    const end = lastDay(addDays(since, 1), 6);
    const rise = later.find((p) => p.rises);
    const usual = later.findLast((p) => p.day <= end) ?? later[0];
    const next = rise && usual && rise.day < usual.day ? rise : usual;
    if (!next) break;
    needed.push(next);
    since = next.day;
  }

  return {
    // 4.4.2: an additional, earlier one when the contract renews for 12 months or longer.
    reminders: needed.map((p) => ({ payment: p.day, earlier: !!p.next && p.next >= addMonths(p.day, 12) })),
    // 6.3: after the introduction, and when the next payment (or the end) lies beyond the 12 months that begin the day before.
    coolingOff: renewals.filter((p) => p.endsIntro || (p.next && p.next > lastDay(addDays(p.day, -1), 12))).map((p) => ({ first: p.day, last: addDays(p.day, 14) })),
  };
}

// ---- contracts described in plain calendar terms ----
export interface Contract {
  madeAt: Date;
  every: Span;
  /** Free or cheaper beginning, in order. Each stretch is charged at its start, `times` times. */
  intro: { length: Span; price: number; times?: number }[];
  price: number;
  /** Fixed total length, or null when it runs until somebody ends it. */
  total: Span | null;
}

/** Period starts up to and including `until`, plus one more. */
export function schedule(c: Contract, until: Day): Schedule {
  const made = londonDay(c.madeAt);
  const lastDay = c.total ? addDays(addSpan(made, c.total), -1) : null;
  const payments: Payment[] = [];
  let from = made;
  const start = c.intro[0]?.price;
  for (const stretch of c.intro) {
    for (let i = 0; i < (stretch.times ?? 1); i++) payments.push({ day: addSpan(from, stretch.length, i), price: stretch.price });
    from = addSpan(from, stretch.length, stretch.times ?? 1);
  }
  for (let i = 0; ; i++) {
    const day = addSpan(from, c.every, i);
    if (lastDay && day > lastDay) break;
    payments.push({ day, price: c.price, endsIntro: i === 0 && c.intro.length > 0 });
    if (day > until) break;
  }
  if (start !== undefined) {
    const rise = payments.findIndex((p) => p.price > start);
    payments.forEach((p, i) => Object.assign(p, { quiet: rise < 0 || i < rise, rises: i === rise }));
  }
  return { made, payments, lastDay };
}

export interface Stop {
  /** exit: no further renewal (4.5). cooling_off: over at once (6). */
  kind: "exit" | "cooling_off";
  at: Date;
  online: boolean;
}

/** Last day of the contract after the person left (4.5.1). */
export function endsOn(s: Schedule, stop: Stop): Day {
  const day = londonDay(stop.at);
  if (stop.kind === "cooling_off") return day;
  const next = s.payments.find((p) => p.day > day)?.day;
  const end = next ? addDays(next, -1) : s.lastDay!;
  return s.lastDay && s.lastDay < end ? s.lastDay : end;
}

/** Until when the end-of-contract notice may be sent: 24 hours after an online exit, else three working days (4.6). */
export const endNoticeBy = (stop: Stop): Date | Day => {
  if (stop.online) return new Date(stop.at.getTime() + 86_400_000);
  let day = londonDay(stop.at);
  for (let left = 3; left > 0; ) if (isWorkingDay((day = addDays(day, 1)))) left--;
  return day;
};

const weekday = (d: Day) => new Date(utc(d)).getUTCDay();
/** England and Wales, the regular bank holidays. One-off ones (a coronation) are not in here. */
export function isWorkingDay(d: Day): boolean {
  if (weekday(d) % 6 === 0) return false;
  const y = Number(d.slice(0, 4));
  const monday = (from: Day) => addDays(from, (8 - weekday(from)) % 7);
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = addDays(`${y}-03-22`, h + l - 7 * m);
  // A holiday on a weekend moves to the next weekday that isn't one already.
  const moved = (from: Day, taken: Day[] = []) => { let x = from; while (weekday(x) % 6 === 0 || taken.includes(x)) x = addDays(x, 1); return x; };
  const christmas = moved(`${y}-12-25`);
  const boxing = moved(`${y}-12-26`, [christmas]);
  return ![moved(`${y}-01-01`), addDays(easter, -2), addDays(easter, 1), monday(`${y}-05-01`), monday(`${y}-05-25`), monday(`${y}-08-25`), christmas, boxing].includes(d);
}

/**
 * Days ahead of the payment a reminder goes out. The guidance leaves the number to the trader (4.4.2); ours is a setting.
 * In a short period it would land before the period began, so it goes out halfway instead.
 */
export const sendOn = (from: Day, payment: Day, days: number, early: boolean): Day => {
  const gap = daysBetween(from, payment);
  return addDays(payment, -Math.min(days, early ? gap : Math.floor(gap / 2)));
};

/**
 * What to give back after a cooling-off cancellation (7.3). The day of the cancellation counts as used: £365 for a year,
 * cancelled on day 4, leaves £4 to pay. `keepNothing` when a condition in Box 2 is missing, or when the setting says so.
 */
export function refundFor(paid: number, periodStart: Day, nextPeriod: Day, cancelled: Day, keepNothing: boolean): number {
  if (keepNothing) return paid;
  const total = daysBetween(periodStart, nextPeriod);
  const used = Math.min(total, Math.max(0, daysBetween(periodStart, cancelled) + 1));
  return paid - Math.floor((paid * used) / total);
}
