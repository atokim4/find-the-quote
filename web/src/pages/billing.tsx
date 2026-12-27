import { useEffect, useRef, useState } from "react";
import { ask, call, type Credit, db, type Story } from "../api.ts";
import { go, useMe } from "../app.tsx";
import { KeyTerms, Letters } from "./leaving.tsx";
import { Button, count, day, Loading, moment, Notice, Page, Trouble, useAction, useLoad } from "../ui.tsx";

const LOCKED = {
  payment_failed: "Your card was declined, so Pro is paused. It comes back by itself as soon as the payment goes through.",
  refunded: "Your last payment was refunded in full, so the account is back on Free.",
  ended: "Your subscription has ended.",
  not_paid_yet: "A subscription was started, but the first payment hasn't gone through.",
} as const;
/** The newest line of the account's history when the person left for checkout. Only a newer one can be about this payment. */
const SEEN = "history-before-checkout";
const KIND: Record<Credit["kind"], string> = { free: "Free this month", pro: "From your Pro plan", topup: "Bought separately" };

export function BillingPage({ paid }: { paid: boolean }) {
  const { me, payments, reload } = useMe();
  const story = useLoad(() => ask<Story>(db.rpc("explain_account", { p_user: me.account.user_id })), [me.account.user_id]);
  const open = useAction(async (action: "subscribe" | "topup" | "portal") => {
    const { url } = await call<{ url: string }>("billing", { action });
    // Read again: the page may not have loaded it yet, and an old line must not pass for this payment.
    const before = await ask<Story>(db.rpc("explain_account", { p_user: me.account.user_id }));
    sessionStorage.setItem(SEEN, before.history[0]?.at ?? "");
    // The simulated pages are part of this site; Stripe's are not.
    if (new URL(url).origin === location.origin) go(new URL(url).hash.slice(1));
    else location.assign(url);
  });
  const check = useAction(async () => {
    await call("billing", { action: "refresh" });
    await Promise.all([reload(), story.reload()]);
  });
  const { account, settings, credits } = me;
  const pro = account.plan === "pro";
  const hasSubscription = ["active", "trialing", "past_due", "unpaid", "paused"].includes(account.subscription_status ?? "");
  return (
    <Page title="Billing">
      {paid && <Waiting story={story.data} reloadStory={story.reload} check={check} />}
      {account.lock_reason && <Notice tone="problem">{LOCKED[account.lock_reason]}</Notice>}
      <div className="plans">
        <section className={pro ? "plan current" : "plan"}>
          <h2>Pro</h2>
          <p className="price">$9 <span>a month</span></p>
          <p>{settings.pro_credits} credits for each paid month and up to 100 transcripts.</p>
          {pro && account.cancels_at ? <p><strong>Ends on {day(account.cancels_at)}.</strong> Credits you paid for stay until they run out.</p> : pro && account.period_end ? <p><strong>Your plan.</strong> Next payment on {day(account.period_end)}.</p> : null}
          {hasSubscription ? <div className="row"><Button tone="plain" busy={open.busy} onClick={() => open.start("portal")}>Manage billing</Button><a className="button quiet" href="#/billing/cancel">{account.cancels_at ? "Cancellation" : "Cancel subscription"}</a></div>
            : <><KeyTerms settings={settings} /><Button busy={open.busy} onClick={() => open.start("subscribe")}>Subscribe and pay $9 a month</Button></>}
        </section>
        <section className="plan">
          <h2>{settings.topup_credits} extra credits</h2>
          <p className="price">$5 <span>once</span></p>
          <p>They work on both plans, never expire, and are used after the ones that do.</p>
          <Button tone="plain" busy={open.busy} onClick={() => open.start("topup")}>Buy credits</Button>
        </section>
      </div>
      <Trouble error={open.error} />
      {payments === "stripe_test" && <p className="small">Stripe's test mode takes the card 4242 4242 4242 4242 with any future date and any code.</p>}
      {!hasSubscription && account.stripe_customer_id && <p className="small"><button type="button" className="linky" disabled={open.busy} onClick={() => open.start("portal")}>Past payments{payments === "simulated" && " and refunds"}</button></p>}

      <h2>Your credits</h2>
      <table className="credits">
        <thead><tr><th scope="col">Where from</th><th scope="col">Left</th><th scope="col">Until</th></tr></thead>
        <tbody>{credits.map((c, i) => <tr key={i}><td>{KIND[c.kind]}</td><td>{c.left_over} of {c.total}</td><td>{c.expires_at ? day(c.expires_at) : "no end"}</td></tr>)}</tbody>
      </table>
      <p className="small">A credit is held when a search starts and only spent when you get the answer. {count(settings.daily_calls_per_person, "AI call")} a day at most.</p>

      {account.stripe_customer_id && <Letters user={account.user_id} state={`${account.period_end} ${account.cancels_at} ${account.subscription_status}`} />}

      <h2>Why your account is the way it is</h2>
      {story.error ? <Notice tone="problem">{story.error}</Notice> : !story.data ? <Loading text="Loading the history…" /> : <StoryView story={story.data} />}
      {account.stripe_customer_id && (
        <div className="row"><Button tone="quiet" busy={check.busy} onClick={() => check.start()}>Compare with {payments === "simulated" ? "the payment books" : "Stripe"} now</Button></div>
      )}
      <Trouble error={check.error} />
    </Page>
  );
}

/** Back from checkout. The money and the message that tells us about it travel separately, so wait a little, then offer to look. */
function Waiting({ story, reloadStory, check }: { story: Story | undefined; reloadStory: () => Promise<void>; check: { start: () => Promise<void>; busy: boolean } }) {
  const { reload } = useMe();
  const [late, setLate] = useState(false);
  const newest = story?.history[0]?.at;
  const arrived = !!newest && Date.parse(newest) > (Date.parse(sessionStorage.getItem(SEEN) || "") || 0);
  const tries = useRef(0);
  useEffect(() => {
    if (arrived) return void reload();
    const timer = setInterval(() => {
      if (++tries.current >= 5) {
        clearInterval(timer);
        setLate(true);
      }
      void reloadStory();
    }, 1500);
    return () => clearInterval(timer);
  }, [arrived, reload, reloadStory]);
  if (arrived) return <Notice tone="good">The payment has arrived. {story.history[0]!.text}</Notice>;
  if (!late) return <Notice>You're back from checkout. Waiting for the payment message…</Notice>;
  return (
    <Notice tone="problem">
      No payment message has reached this app yet. If you did pay, nothing is lost: a regular check compares every account with the payment books and repairs it. You can also run that check yourself.
      <Button busy={check.busy} onClick={() => check.start()}>Check my payment now</Button>
    </Notice>
  );
}

export const StoryView = ({ story }: { story: Story }) => (
  <div className="story">
    <p><strong>{story.now}</strong> {story.todo}</p>
    {story.written_off_credits > 0 && <p>{count(story.written_off_credits, "credit")} were used before a refund and written off.</p>}
    {story.history.length > 0 && <ol>{story.history.map((h, i) => <li key={i}><time dateTime={h.at}>{moment(h.at)}</time><span>{h.text}</span></li>)}</ol>}
    {story.last_checked && <p className="small">Last compared with the payment side on {moment(story.last_checked)}.</p>}
  </div>
);
