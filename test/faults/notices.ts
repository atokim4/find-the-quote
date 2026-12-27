// Seeded kill runs for the dated notices, on a real Postgres. Each seed is one subscriber's year: plans of any length, trials,
// cancellations, changes of mind. It is lived twice. Once undisturbed: that gives the letters the person must get. Once with
// messages from Stripe lost and timer runs that overlap and die before or after any database call or any hand-over of a mail.
// Afterwards both mailboxes must be the same, letter for letter.
// Control: "a mail 7 days before every renewal, marked as sent afterwards" lives through the same thing.
// Stripe is simulated here (fake-stripe.ts). Usage: node test/faults/notices.ts [seeds] [first seed] [report file]
import { writeFileSync } from "node:fs";
import { startStack } from "../../dev/stack.ts";
import type { Mail } from "../../functions-src/lib/outbox.ts";
import { londonDay } from "../../functions-src/lib/uk-rules.ts";
import { handleSweep } from "../../functions-src/sweep.ts";
import { crashable, Dropped, mortalDb, rng, SWEEP_SECRET } from "../kit.ts";
import { world } from "../world.ts";

const SEEDS = Number(process.argv[2] ?? 200), FIRST = Number(process.argv[3] ?? 1), REPORT = process.argv[4];
const DAY = 86_400;
console.error = () => {}; // the timer reports every simulated outage
const stack = await startStack();
const t = { histories: 0, letters: 0, timer_runs: 0, killed: 0, killed_while_mailing: 0, handed_over_again: 0, messages_lost: 0, lost: 0, doubled: 0, wrong: 0, control_lost: 0, control_doubled: 0, control_wrong: 0 };
const kinds: Record<string, number> = {};
const bad: string[] = [];
type Letters = string[];

/** times: the moments the timer matters. The undisturbed life finds them, the disturbed one repeats them. */
async function live(seed: number, times: number[], killing: boolean) {
  const first = times.length === 0;
  const r = rng(seed * 7919), net = rng(seed * 104_729);
  const w = await world(stack);
  await stack.sql.query("update public.accounts set stripe_customer_id = null where user_id <> $1", [w.user]);
  const day0 = Date.parse("2027-01-01T00:00:00Z") / 1000 + r.int(420) * DAY;
  let at = day0 + (8 + r.int(10)) * 3600, late = 0;
  w.fake.time = () => at;
  w.deps.now = () => at + late;
  w.deps.env.noticeRulesFrom = "2027-01-01";
  const length = r.pick([["week", 1], ["month", 1], ["month", 1], ["month", 3], ["month", 6], ["month", 9], ["year", 1]] as const);
  w.fake.plan = { unit: length[0], count: length[1], price: 900 + 100 * r.int(5), trialDays: r.pick([0, 0, 7, 14, 30]) };
  await w.pay("subscribe");
  await w.deliver();

  const ids = new Set<string>();
  const control = { marked: new Set<string>(), sent: [] as Letters };
  /** One run of the timer. It may die at one point, chosen beforehand. */
  const timer = async (dies: boolean, at: number, mailDies: boolean) => {
    let n = 0;
    t.timer_runs++;
    const inner = w.deps.mail;
    await crashable(async (die) => {
      const gone = async (mailing: boolean) => { t.killed++; if (mailing) t.killed_while_mailing++; await die(); };
      const mail: Mail = { async send(m) {
        if (dies && mailDies && at % 2 === 0) await gone(true);
        if (ids.has(m.id)) t.handed_over_again++;
        ids.add(m.id);
        const accepted = await inner.send(m);
        if (dies && mailDies) await gone(true);
        return accepted;
      } };
      const db = mortalDb(w.deps.db, async () => { t.killed++; return die(); }, () => dies && !mailDies && n++ === at);
      await handleSweep(new Request("http://local/", { method: "POST", headers: { "x-sweep-secret": SWEEP_SECRET } }), { ...w.deps, db, mail });
    }).catch((e) => { if (!(e instanceof Dropped)) throw e; });
  };
  const naive = (dies: boolean) => {
    for (const s of w.fake.subs.values()) {
      const due = s.items.data[0].current_period_end as number, key = `${s.id} ${due}`;
      if (s.status === "canceled" || s.cancel_at_period_end || due - 7 * DAY > at || control.marked.has(key)) continue;
      control.sent.push(`reminder ${londonDay(due * 1000)}`);
      if (dies) return; // after the mail, before the mark
      control.marked.add(key);
    }
  };

  for (let i = 0; i < 26; i++) {
    if (first) {
      const next = (await stack.sql.query("select extract(epoch from min(send_at))::bigint s from public.notices where user_id = $1 and status = 'planned' and send_at > to_timestamp($2)", [w.user, at])).rows[0].s;
      const jump = r.chance(0.6) && next ? Math.floor(Number(next) / DAY) * DAY + DAY : Math.floor(at / DAY) * DAY + (1 + r.int(6)) * DAY;
      times.push(Math.max(jump, Math.floor(at / DAY) * DAY + DAY) + (8 + r.int(10)) * 3600);
    } else { r.chance(0.6); }
    at = times[i]!;
    late = 0;
    w.fake.advance();
    // What the person does. Its own dice, so that both lives match.
    const d = rng(seed * 31_337 + i), s = w.sub();
    if (d.chance(0.22)) {
      if (s.status === "canceled") { if (d.chance(0.6)) { await w.pay("subscribe"); } }
      else if (s.status === "trialing" && d.chance(0.5)) { const end = s.trial_end + 5 * DAY; s.trial_end = s.billing_cycle_anchor = s.items.data[0].current_period_end = end; }
      else if (d.chance(0.15)) w.fake.cancelNow(s);
      else w.fake.cancelAtEnd(s, !s.cancel_at_period_end);
    }
    if (killing) t.messages_lost += w.fake.outbox.length;
    if (!killing || net.chance(0.4)) { if (killing) t.messages_lost -= w.fake.outbox.length; await w.deliver(); } else w.loseMessages();
    const recheck = () => stack.sql.query("update public.accounts set checked_at = null where user_id = $1", [w.user]);
    if (killing) {
      for (let k = 1 + net.int(3); k > 0; k--) {
        await recheck();
        await Promise.all(Array.from({ length: net.chance(0.3) ? 3 : 1 }, () => timer(net.chance(0.75), net.int(14), net.chance(0.5))));
        late += 180; // the next run of the timer; a dead one's claim is over by then
      }
      naive(net.chance(0.3));
    }
    await recheck();
    await timer(false, 0, false);
    if (killing) naive(false);
  }
  const { rows } = await stack.sql.query("select to_char(sent_at at time zone 'utc', 'YYYY-MM-DD') || E'\\n' || subject || E'\\n' || body l from public.mailbox where user_id = $1 order by 1", [w.user]);
  const plan = (await stack.sql.query("select kind, about, count(*) over (partition by status)::int n, status from public.notices where user_id = $1 and status = 'sent'", [w.user])).rows as { kind: string; about: string }[];
  return { letters: rows.map((x) => x.l as string), sent: plan.map((n) => `${n.kind} ${n.about}`), control: control.sent };
}
/** What is missing from `got`, what is in it twice, and what should not be there at all. */
function compare(want: Letters, got: Letters) {
  const left = [...got];
  const lost = want.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; });
  return { lost, doubled: left.filter((x) => want.includes(x)), wrong: left.filter((x) => !want.includes(x)) };
}

for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
  const times: number[] = [];
  const calm = await live(seed, times, false), rough = await live(seed, times, true);
  t.histories++;
  t.letters += calm.letters.length;
  for (const x of calm.sent) { const k = x.split(" ")[0]!; kinds[k] = (kinds[k] ?? 0) + 1; }
  const c = compare(calm.letters, rough.letters), n = compare(calm.sent, rough.control);
  t.lost += c.lost.length; t.doubled += c.doubled.length; t.wrong += c.wrong.length;
  t.control_lost += n.lost.length; t.control_doubled += n.doubled.length; t.control_wrong += n.wrong.length;
  if (c.lost.length + c.doubled.length + c.wrong.length) bad.push(`seed ${seed}: ${JSON.stringify({ lost: c.lost, doubled: c.doubled, wrong: c.wrong }).slice(0, 900)}`);
}
await stack.stop();
if (REPORT) writeFileSync(REPORT, `${JSON.stringify({ seeds: [FIRST, FIRST + SEEDS - 1], ...t, kinds, bad }, null, 2)}\n`);
console.log(JSON.stringify({ ...t, kinds }));
if (bad.length) console.log(bad.slice(0, 5).join("\n"));
process.exit(bad.length ? 1 : 0);
