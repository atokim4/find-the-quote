import { ask, call, db, type Letter, type Offer, type Planned, type Settings } from "../api.ts";
import { useMe } from "../app.tsx";
import { Button, day, dollars, Loading, Notice, Page, Trouble, useAction, useLoad } from "../ui.tsx";

const PLANNED: Record<Planned["kind"], string> = { early_reminder: "Early reminder", reminder: "Reminder", cooling_off: "Notice about your right to cancel", end: "Notice that your subscription ends" };

/** Everything that matters about the price, next to the button that costs money. */
export const KeyTerms = ({ settings }: { settings: Settings }) => (
  <div className="terms">
    <h3>What you agree to</h3>
    <ul>
      <li><strong>$9 today, then $9 every month.</strong> It renews by itself until you cancel.</li>
      <li>There is no minimum time. The least you can pay is $9.</li>
      <li>Cancel on the billing page with one button, right up to the next payment. No notice needed. You keep Pro until the end of the month you paid for.</li>
      <li>In the first 14 days you can also cancel and get all your money back.</li>
      <li>We remind you about every six months, {settings.reminder_days} days before a payment. The reminder appears on this page.</li>
    </ul>
  </div>
);

export function Letters({ user, state }: { user: string; state: string }) {
  const letters = useLoad(() => ask<Letter[]>(db.from("mailbox").select("id, subject, body, sent_at").eq("user_id", user).order("sent_at", { ascending: false }).limit(50)), [user, state]);
  const next = useLoad(() => ask<Planned[]>(db.from("notices").select("kind, about, send_at").eq("user_id", user).eq("status", "planned").order("send_at").limit(1)), [user, state]);
  const coming = next.data?.[0];
  return (
    <>
      <h2>Notices about your subscription</h2>
      {letters.error ? <Notice tone="problem">{letters.error}</Notice> : !letters.data ? <Loading text="Loading your notices…" /> : !letters.data.length ? <p>None so far.</p> : (
        <div className="letters">
          {letters.data.map((l) => (
            <details key={l.id}>
              <summary><time dateTime={l.sent_at}>{day(l.sent_at)}</time><span>{l.subject}</span></summary>
              {l.body.split("\n\n").map((p, i) => <p key={i}>{p}</p>)}
            </details>
          ))}
        </div>
      )}
      <p className="small">{coming && `Next: ${PLANNED[coming.kind].toLowerCase()} on ${day(coming.send_at)}. `}This is a demo, so notices appear here and no email is sent.</p>
    </>
  );
}

export function CancelPage() {
  const { me: { account }, reload } = useMe();
  const running = ["active", "trialing", "past_due", "unpaid", "paused"].includes(account.subscription_status ?? "");
  const unpaid = ["past_due", "unpaid"].includes(account.subscription_status ?? "");
  const offer = useLoad(async () => (running ? call<Offer>("billing", { action: "leaving" }) : { cooling_off: null }), [running, account.cancels_at]);
  const act = useAction(async (action: "cancel" | "keep" | "cool_off") => {
    await call("billing", { action });
    await reload();
  });
  const back = offer.data?.cooling_off;
  return (
    <Page title="Cancel subscription">
      {!running ? <Notice>{account.lock_reason === "ended" || account.lock_reason === "refunded" ? "Your subscription has ended. Nothing more will be taken." : "You have no running subscription."}</Notice> : (
        <>
          {account.cancels_at ? (
            <section className="way">
              <Notice tone="good">Cancelled. Your subscription ends on {day(account.cancels_at)}, and no further payment will be taken.</Notice>
              <Button tone="plain" busy={act.busy} onClick={() => act.start("keep")}>Keep my subscription after all</Button>
            </section>
          ) : (
            <section className="way">
              <h2>Stop the next payment</h2>
              <p>{unpaid ? "Your last payment didn't go through, so there is no paid time to keep. The subscription ends at once and nothing more is taken." : account.period_end ? `You keep Pro until ${day(account.period_end)}. After that nothing more is taken.` : "Nothing more is taken."}</p>
              <Button busy={act.busy} onClick={() => act.start("cancel")}>Cancel subscription</Button>
            </section>
          )}
          {offer.error ? <Notice tone="problem">{offer.error}</Notice> : !offer.data ? <Loading text="Checking whether you can get money back…" /> : back && (
            <section className="way">
              <h2>Or end it today and get {back.currency === "usd" ? dollars(back.refund) : (back.refund / 100).toFixed(2)} back</h2>
              <p>
                You can do this until {day(`${back.last}T12:00:00Z`)}. Pro and its credits end at once.
                {back.which === "renewal" && " We keep a share for the days you have used since the renewal."}
              </p>
              <Button tone="plain" busy={act.busy} onClick={() => act.start("cool_off")}>Cancel and get a refund</Button>
            </section>
          )}
        </>
      )}
      <Trouble error={act.error} />
      <p><a href="#/billing">Back to billing</a></p>
    </Page>
  );
}
