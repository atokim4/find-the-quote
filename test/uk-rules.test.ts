// The guidance's own examples and the edges around them. Section numbers are those of the gov.uk guidance, December 2026.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addMonths, type Contract, type Day, endNoticeBy, endsOn, initialCoolingOffEnds, isWorkingDay, londonDay, noticesOwed, refundFor, schedule, sendOn, type Span } from "../functions-src/lib/uk-rules.ts";

const span = (count: number, unit: Span["unit"]): Span => ({ count, unit });
const contract = (day: Day, every: Span, more: Partial<Contract> = {}): Contract => ({ madeAt: new Date(`${day}T10:00:00Z`), every, intro: [], price: 30, total: null, ...more });
const owed = (c: Contract, until: Day) => {
  const o = noticesOwed(schedule(c, until));
  return { reminders: o.reminders.filter((r) => r.payment <= until).map((r) => r.payment + (r.earlier ? " twice" : "")), coolingOff: o.coolingOff.filter((x) => x.first <= until).map((x) => `${x.first}..${x.last}`) };
};

test("4.4.1 a: 1 June, monthly: before 1 December and before the next 1 June", () => {
  assert.deepEqual(owed(contract("2027-06-01", span(1, "month")), "2028-12-31"), { reminders: ["2027-12-01", "2028-06-01", "2028-12-01"], coolingOff: [] });
});
test("4.4.1 a: weekly takes the last payment inside each six months; quarterly every second one", () => {
  assert.deepEqual(owed(contract("2027-06-01", span(1, "week")), "2028-06-30").reminders, ["2027-11-30", "2028-05-30"]);
  assert.deepEqual(owed(contract("2027-01-15", span(3, "month")), "2028-01-31").reminders, ["2027-07-15", "2028-01-15"]);
});
test("4.4.1 a: every 6 or 9 months: before each payment", () => {
  assert.deepEqual(owed(contract("2027-01-10", span(6, "month")), "2028-07-31").reminders, ["2027-07-10", "2028-01-10", "2028-07-10"]);
  assert.deepEqual(owed(contract("2027-01-10", span(9, "month")), "2028-07-31"), { reminders: ["2027-10-10", "2028-07-10"], coolingOff: [] });
});
test("4.4.1 b, 4.4.2, 6.3: yearly: two reminders and a cooling-off notice each time", () => {
  assert.deepEqual(owed(contract("2027-03-05", span(12, "month")), "2029-12-31"), { reminders: ["2028-03-05 twice", "2029-03-05 twice"], coolingOff: ["2028-03-05..2028-03-19", "2029-03-05..2029-03-19"] });
});
test("scenario 1: a free first week, then weekly", () => {
  assert.deepEqual(owed(contract("2027-02-01", span(1, "week"), { intro: [{ length: span(1, "week"), price: 0 }] }), "2027-08-31"), { reminders: ["2027-02-08", "2027-08-02"], coolingOff: ["2027-02-08..2027-02-22"] });
});
test("scenario 2: first month at half price", () => {
  assert.deepEqual(owed(contract("2027-02-01", span(1, "month"), { intro: [{ length: span(1, "month"), price: 15 }] }), "2027-12-31"), { reminders: ["2027-03-01", "2027-09-01"], coolingOff: ["2027-03-01..2027-03-15"] });
});
test("scenario 3: 50, 25, 10 percent off: a reminder before month 2, cooling-off when the discounts are over", () => {
  const intro = [15, 22.5, 27].map((price) => ({ length: span(1, "month"), price }));
  assert.deepEqual(owed(contract("2027-02-01", span(1, "month"), { intro }), "2027-10-31"), { reminders: ["2027-03-01", "2027-09-01"], coolingOff: ["2027-05-01..2027-05-15"] });
});
test("scenario 4: three months at the same half price: a reminder before month 4 only", () => {
  assert.deepEqual(owed(contract("2027-02-01", span(1, "month"), { intro: [{ length: span(1, "month"), price: 15, times: 3 }] }), "2027-11-30"), { reminders: ["2027-05-01", "2027-11-01"], coolingOff: ["2027-05-01..2027-05-15"] });
});
test("FAQ 23: three free months, then every six months", () => {
  assert.deepEqual(owed(contract("2027-02-01", span(1, "month"), { intro: [{ length: span(1, "month"), price: 0, times: 3 }] }), "2027-11-30").reminders, ["2027-05-01", "2027-11-01"]);
});
test("a free trial into a yearly plan is reminded twice", () => {
  assert.deepEqual(owed(contract("2027-02-01", span(1, "year"), { intro: [{ length: span(14, "day"), price: 0 }] }), "2027-12-31"), { reminders: ["2027-02-15 twice"], coolingOff: ["2027-02-15..2027-03-01"] });
});
test("Annex C: yearly for three years: the last renewal still counts, then nothing", () => {
  assert.deepEqual(owed(contract("2027-01-01", span(1, "year"), { total: span(3, "year") }), "2031-12-31"), { reminders: ["2028-01-01 twice", "2029-01-01 twice"], coolingOff: ["2028-01-01..2028-01-15", "2029-01-01..2029-01-15"] });
});
test("month ends and the leap day", () => {
  assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
  assert.deepEqual(owed(contract("2027-08-31", span(1, "month")), "2028-12-31").reminders, ["2028-02-29", "2028-08-31"]);
  assert.deepEqual(owed(contract("2028-02-29", span(1, "year")), "2032-12-31").reminders, ["2029-02-28 twice", "2030-02-28 twice", "2031-02-28 twice", "2032-02-29 twice"]);
});
test("the day is the one in London", () => {
  assert.equal(londonDay(new Date("2027-06-30T23:30:00Z")), "2027-07-01");
  assert.equal(londonDay(new Date("2026-12-31T23:30:00Z")), "2026-12-31");
  assert.equal(schedule({ ...contract("2027-06-30", span(1, "month")), madeAt: new Date("2027-06-30T23:30:00Z") }, "2027-08-31").payments[1]!.day, "2027-08-01");
});
test("4.5.1: 1 March, monthly: an exit on the 18th ends the month, a cancellation on the 4th ends it at once", () => {
  const s = schedule(contract("2027-03-01", span(1, "month")), "2027-12-31");
  assert.equal(endsOn(s, { kind: "exit", at: new Date("2027-03-18T09:00:00Z"), online: true }), "2027-03-31");
  assert.equal(endsOn(s, { kind: "cooling_off", at: new Date("2027-03-04T09:00:00Z"), online: true }), "2027-03-04");
});
test("4.6: 24 hours online, also when the clocks change; three working days otherwise", () => {
  const by = (at: string, online: boolean) => { const x = endNoticeBy({ kind: "exit", at: new Date(at), online }); return typeof x === "string" ? x : x.toISOString(); };
  assert.equal(by("2027-03-27T12:00:00Z", true), "2027-03-28T12:00:00.000Z");
  assert.equal(by("2027-03-18T09:00:00Z", false), "2027-03-23");
  assert.equal(by("2027-03-25T09:00:00Z", false), "2027-04-01", "Good Friday and Easter Monday don't count");
  assert.equal(by("2027-12-24T09:00:00Z", false), "2027-12-31", "Christmas falls on a weekend, so Monday and Tuesday are holidays");
});
test("bank holidays of England and Wales, 2026 to 2028", () => {
  const list = (y: number) => { const out: string[] = []; for (let d = Date.UTC(y, 0, 1); d < Date.UTC(y + 1, 0, 1); d += 86_400_000) { const day = new Date(d); if (day.getUTCDay() % 6 && !isWorkingDay(day.toISOString().slice(0, 10))) out.push(day.toISOString().slice(5, 10)); } return out.join(" "); };
  assert.equal(list(2026), "01-01 04-03 04-06 05-04 05-25 08-31 12-25 12-28");
  assert.equal(list(2027), "01-01 03-26 03-29 05-03 05-31 08-30 12-27 12-28");
  assert.equal(list(2028), "01-03 04-14 04-17 05-01 05-29 08-28 12-25 12-26");
});
test("6.1: the first 14 days", () => assert.equal(initialCoolingOffEnds("2027-01-01"), "2027-01-15"));
test("7.3: £365 a year, cancelled on day 4: £4 stay, £361 go back", () => {
  assert.equal(refundFor(36_500, "2027-02-01", "2028-02-01", "2027-02-04", false), 36_100);
  assert.equal(refundFor(36_500, "2027-02-01", "2028-02-01", "2027-02-04", true), 36_500);
  assert.equal(refundFor(900, "2027-02-01", "2027-03-01", "2027-02-01", false), 868, "part of a cent goes to the person");
});
test("our setting: 7 days ahead, 30 for the early one, halfway when the period is shorter", () => {
  assert.equal(sendOn("2027-06-01", "2027-07-01", 7, false), "2027-06-24");
  assert.equal(sendOn("2027-02-01", "2027-02-15", 30, true), "2027-02-01");
  assert.equal(sendOn("2027-02-01", "2027-02-06", 7, false), "2027-02-04");
});
