import { type FormEvent, useState } from "react";
import { db, Problem, sourceUrl } from "../api.ts";
import type { Payments } from "../app.tsx";
import { Button, Notice, Place, Trouble, useAction } from "../ui.tsx";

/** The login service answers in codes; these are the ones a person can run into. */
function explain(message: string): string {
  if (/invalid login/i.test(message)) return "That email and password don't match an account. Demo and deleted accounts can't be opened again.";
  if (/already registered/i.test(message)) return "There is already an account with this email. Sign in instead.";
  if (/database error/i.test(message)) return "No new account right now: this demo opens a limited number each hour. Try again at the top of the hour.";
  if (/rate limit|too many/i.test(message)) return "Too many tries. Wait a minute and try again.";
  if (/password/i.test(message)) return "Choose a password with at least 8 characters.";
  if (/fetch/i.test(message)) return "No answer from the server. Check your connection and try again.";
  return "That didn't work. Try again in a moment.";
}

export function WelcomePage({ tryIt, payments, refused, left }: { tryIt: () => Promise<void>; payments: Payments | null; refused: string; left: "gone" | "closing" | null }) {
  const [creating, setCreating] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const demo = useAction(tryIt);
  const enter = useAction(async () => {
    if (creating && password.length < 8) throw new Problem("Choose a password with at least 8 characters.");
    const { data, error } = creating ? await db.auth.signUp({ email, password }) : await db.auth.signInWithPassword({ email, password });
    if (error) throw new Problem(explain(error.message));
    if (!data.session) throw new Problem("The account needs a confirmed email address, and this demo can't send mail. Use the demo account instead.");
  });

  return (
    <main className="welcome">
      <section className="pitch">
        <p className="wordmark">Find the quote</p>
        <h1>You remember what they said. Not the words they used.</h1>
        <p className="lead">Paste an interview transcript, describe the moment you're after, and get the passage back with its speaker and time.</p>
        {left === "gone" && <Notice tone="good">Your account and everything in it were deleted.</Notice>}
        {left === "closing" && <Notice>Your account is closed, but not everything is deleted yet: one step didn't go through. It is tried again every few minutes until it is done.</Notice>}
        <div className="pitch-go">
          <Button busy={demo.busy} onClick={() => demo.start()}>Try it with two sample interviews</Button>
          <p>No email needed. The demo account is deleted after a day.</p>
        </div>
        <Trouble error={refused ? { text: refused, code: "" } : null} />
        <figure className="specimen">
          <figcaption>Searching for <q>a relative who disapproved</q></figcaption>
          <blockquote><mark>My brother didn't speak to me for most of that spring. He had left a good trade for a restaurant once and it took his flat. He wasn't angry, he was watching it happen again.</mark></blockquote>
          <p className="by">Maren, 00:01:47 <span>from a made-up sample</span></p>
          <Place at={3} of={10} others={[7]} />
        </figure>
      </section>
      <section className="door" aria-labelledby="door-title">
        <h2 id="door-title">{creating ? "Create an account" : "Sign in"}</h2>
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); void enter.start(); }}>
          <label>Email<input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <label>Password<input type="password" required autoComplete={creating ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
          <Trouble error={enter.error} />
          <Button type="submit" busy={enter.busy}>{creating ? "Create account" : "Sign in"}</Button>
        </form>
        <Button tone="quiet" onClick={() => { setCreating(!creating); enter.clear(); }}>{creating ? "I have an account" : "Create an account"}</Button>
        <p className="small">This demo sends no email at all, so a forgotten password can't be reset. Any address works, also a made-up one. Accounts are deleted after two weeks.</p>
        <div className="about">
          <h3>What this is</h3>
          <p>A personal project from December 2026, built to do the part that handles money properly: plans, credits that are held before each AI call, failed cards, refunds, cancellations and account deletion.</p>
          <p>
            {payments === "stripe_test" ? "Payments run in Stripe's test mode. No real money moves." : "Payments on this site are simulated. No card is asked for and no money moves."}
            {sourceUrl && <> <a href={sourceUrl}>Read the source</a></>}
          </p>
        </div>
      </section>
    </main>
  );
}
