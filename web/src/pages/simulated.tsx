import { type ReactNode, useState } from "react";
import { call } from "../api.ts";
import { go, useMe } from "../app.tsx";
import { Button, day, dollars, Loading, Notice, Trouble, useAction, useLoad, Page } from "../ui.tsx";

interface Books {
  sessions: { id: string; mode: "subscription" | "payment"; status: "open" | "complete" | "expired" }[];
  subscription: { status: "active" | "past_due" | "canceled"; cancels: boolean; period_end: number } | null;
  payments: { id: string; what: "pro" | "topup"; amount: number; refunded: number }[];
}
interface Told {
  messages: { type: string; answer: number | null }[];
}
const look = () => call<Books>("simulated-stripe", { action: "look" });
const act = (step: string, lose: boolean, target?: string) => call<Told>("simulated-stripe", { action: "do", step, lose, target });

const Frame = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="stand-in">
    <p className="stand-in-label">Simulated payment page. This is not Stripe: no card, no money.</p>
    <Page title={title}>{children}</Page>
  </div>
);
const Lose = ({ lose, set }: { lose: boolean; set: (on: boolean) => void }) => (
  <label className="check"><input type="checkbox" checked={lose} onChange={(e) => set(e.target.checked)} /><span>Lose the message about it. In real life that is how people end up paid but locked. See what this app does then.</span></label>
);

export function SimulatedPay({ id }: { id: string }) {
  const books = useLoad(look, [id]);
  const [lose, setLose] = useState(false);
  const pay = useAction(async () => {
    try {
      await act("pay", lose, id);
      go("/billing?paid=1");
    } catch (e) {
      await books.reload();
      throw e;
    }
  });
  const session = books.data?.sessions.find((s) => s.id === id);
  const plan = session?.mode === "subscription";
  return (
    <Frame title="Checkout">
      {books.error ? <Notice tone="problem">{books.error}</Notice> : !books.data ? <Loading text="Opening the checkout…" /> : !session ? <p>There is no such checkout. <a href="#/billing">Back to billing</a></p>
        : session.status !== "open" ? <p>{session.status === "complete" ? "This checkout is already paid. It can't be paid twice." : "This checkout has expired."} <a href="#/billing">Back to billing</a></p>
        : (
          <>
            <p className="price">{plan ? "$9" : "$5"} <span>{plan ? "a month, Find the quote Pro" : "once, 200 extra credits"}</span></p>
            <Lose lose={lose} set={setLose} />
            <div className="row"><Button busy={pay.busy} onClick={() => pay.start()}>Pay with a pretend card</Button><a className="button quiet" href="#/billing">Go back without paying</a></div>
          </>
        )}
      <Trouble error={pay.error} />
    </Frame>
  );
}

export function SimulatedStripe() {
  const { reload } = useMe();
  const books = useLoad(look, []);
  const [lose, setLose] = useState(false);
  const [told, setTold] = useState<Told["messages"] | null>(null);
  const step = useAction(async (what: string, target?: string) => {
    setTold(null);
    try {
      setTold((await act(what, lose, target)).messages);
    } finally {
      await Promise.all([books.reload(), reload()]);
    }
  });
  const b = books.data;
  const sub = b?.subscription;
  const Do = ({ what, target, children }: { what: string; target?: string; children: ReactNode }) => <Button tone="plain" disabled={step.busy} onClick={() => step.start(what, target)}>{children}</Button>;
  return (
    <Frame title="Payments and subscription">
      {books.error && <Notice tone="problem">{books.error}</Notice>}
      {!b ? !books.error && <Loading text="Opening the books…" /> : (
        <>
          <h2>Subscription</h2>
          {!sub || sub.status === "canceled" ? <p>{sub ? "Cancelled." : "None."}</p> : (
            <>
              <p>{sub.status === "past_due" ? "The last payment was declined." : sub.cancels ? `Ends on ${day(new Date(sub.period_end * 1000).toISOString())}.` : `Active, next payment on ${day(new Date(sub.period_end * 1000).toISOString())}.`}</p>
              <div className="row tight">
                {sub.status === "past_due" ? <Do what="card_replaced">Use a new card</Do> : (
                  <>
                    <Do what="month_paid">{sub.cancels ? "Let the month end" : "Let a month pass, card works"}</Do>
                    {!sub.cancels && <Do what="half_year">Let six months pass, card works</Do>}
                    {!sub.cancels && <Do what="month_declined">Let a month pass, card declined</Do>}
                    {sub.cancels ? <Do what="cancel_undo">Keep the subscription</Do> : <Do what="cancel_later">Cancel at the end of the month</Do>}
                  </>
                )}
                <Do what="cancel_now">Cancel right now</Do>
              </div>
            </>
          )}
          <h2>Payments</h2>
          {!b.payments.length ? <p>None yet.</p> : (
            <ul className="list pays">
              {b.payments.map((p) => (
                <li key={p.id}>
                  <strong>{dollars(p.amount)}</strong>
                  <span>{p.what === "pro" ? "Pro, one month" : "Extra credits"}{p.refunded > 0 && `, ${p.refunded >= p.amount ? "refunded" : `${dollars(p.refunded)} refunded`}`}</span>
                  {p.refunded < p.amount && <span className="row tight"><Do what="refund_full" target={p.id}>{p.refunded ? "Refund the rest" : "Refund"}</Do>{!p.refunded && <Do what="refund_half" target={p.id}>Refund half</Do>}</span>}
                </li>
              ))}
            </ul>
          )}
          <Lose lose={lose} set={setLose} />
          <Trouble error={step.error} />
          {told && (
            <Notice tone={told.every((m) => m.answer === 200) ? "good" : "info"}>
              {told.every((m) => m.answer === null) ? "Done, and the message was lost. The app doesn't know yet." : "Done. Messages sent to the app:"}
              <ul className="told">{told.map((m, i) => <li key={i}><code>{m.type}</code> {m.answer === null ? "lost" : m.answer === 200 ? "received" : "not accepted, the regular check will find it"}</li>)}</ul>
            </Notice>
          )}
          <div className="row"><a className="button main" href="#/billing">Back to billing</a></div>
        </>
      )}
    </Frame>
  );
}
