import type { Session } from "@supabase/supabase-js";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { ask, call, db, loadMe, makeSearchable, type Me } from "./api.ts";
import { AccountPage } from "./pages/account.tsx";
import { AdminPage } from "./pages/admin.tsx";
import { BillingPage } from "./pages/billing.tsx";
import { CancelPage } from "./pages/leaving.tsx";
import { SavedPage } from "./pages/saved.tsx";
import { forgetSearch, SearchPage } from "./pages/search.tsx";
import { SimulatedPay, SimulatedStripe } from "./pages/simulated.tsx";
import { AddPage, ReadPage, TranscriptsPage } from "./pages/transcripts.tsx";
import { WelcomePage } from "./pages/welcome.tsx";
import { parseTranscript } from "./parse.ts";
import { SAMPLES } from "./samples.ts";
import { Button, Icon, Loading, moment, Notice, Page, say } from "./ui.tsx";

export type Payments = "simulated" | "stripe_test";
interface Shared {
  me: Me;
  payments: Payments | null;
  reload: () => Promise<Me | null>;
}
const Ctx = createContext<Shared | null>(null);
export const useMe = () => useContext(Ctx)!;

export const go = (path: string) => void (location.hash = path);

function useRoute() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
  return { parts: path.split("/").filter(Boolean), query: new URLSearchParams(query) };
}

/** Adds both sample interviews and makes them searchable, with the same calls a person would make. */
export async function addSamples(onStep: (text: string) => void) {
  for (const sample of SAMPLES) {
    onStep("Adding a sample interview");
    const passages = parseTranscript(sample.text);
    const id = await ask<string>(db.rpc("add_transcript", { p_title: sample.title, p_passages: passages }));
    await makeSearchable(id, passages.length, new Set(), (done, of) => onStep(`Reading “${sample.title.replace("Sample: ", "")}” for search, part ${Math.min(done + 1, of)} of ${of}`));
  }
}

const NAV = [
  ["search", "Search", "search"],
  ["transcripts", "Transcripts", "file"],
  ["saved", "Saved", "mark"],
  ["billing", "Billing", "card"],
  ["account", "Account", "person"],
] as const;

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);
  const [trouble, setTrouble] = useState("");
  const [payments, setPayments] = useState<Payments | null>(null);
  const [starting, setStarting] = useState("");
  const [refused, setRefused] = useState("");
  const [note, setNote] = useState("");
  const { parts, query } = useRoute();
  const userId = session?.user.id;

  useEffect(() => {
    void db.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = db.auth.onAuthStateChange((_, next) => setSession(next));
    call<{ payments: Payments }>("demo", { action: "info" }).then((i) => setPayments(i.payments), () => {});
    return () => data.subscription.unsubscribe();
  }, []);

  const reload = useCallback(async () => {
    const next = await loadMe();
    if (next) setMe(next);
    else await db.auth.signOut({ scope: "local" }); // the account was deleted, only the login token is left
    return next;
  }, []);
  useEffect(() => {
    forgetSearch(); // whoever comes next must not see the last person's results
    setMe(null);
    setTrouble("");
    if (userId) reload().catch((e) => setTrouble(say(e)));
  }, [userId, reload]);

  const tryIt = async () => {
    setNote("");
    setRefused("");
    setStarting("Making a throwaway account");
    try {
      const login = await call<{ email: string; password: string }>("demo", { action: "start" });
      const { error } = await db.auth.signInWithPassword(login);
      if (error) throw error;
      try {
        await addSamples(setStarting);
      } catch (e) {
        setNote(`Your account is ready, but the samples aren't complete: ${say(e)}`);
      }
      await reload();
      go("/search");
    } catch (e) {
      setRefused(say(e)); // the welcome page was gone meanwhile, so it can't keep this itself
    } finally {
      setStarting("");
    }
  };

  if (starting)
    return (
      <main className="starting">
        <p className="wordmark">Find the quote</p>
        <h1>Setting up your demo</h1>
        <Loading text={`${starting}…`} />
      </main>
    );
  if (session === undefined) return <main className="starting"><Loading text="Opening…" /></main>;
  if (!session) return <WelcomePage tryIt={tryIt} payments={payments} refused={refused} left={parts[0] === "gone" || parts[0] === "closing" ? parts[0] : null} />;
  if (!me)
    return (
      <main className="starting">
        {trouble ? <><Notice tone="problem">{trouble}</Notice><Button onClick={() => location.reload()}>Reload</Button></> : <Loading text="Opening your account…" />}
      </main>
    );

  // "gone" and "closing" are messages for the welcome page; whoever signs in after one starts at the search.
  const [first = "search", second, third] = parts[0] === "gone" || parts[0] === "closing" ? [] : parts;
  const page =
    first === "search" ? <SearchPage />
    : first === "transcripts" && second === "new" ? <AddPage />
    : first === "transcripts" && second ? <ReadPage key={second} id={second} at={Number(query.get("at")) || null} />
    : first === "transcripts" ? <TranscriptsPage />
    : first === "saved" ? <SavedPage />
    : first === "billing" ? (second === "cancel" ? <CancelPage /> : <BillingPage paid={query.has("paid")} />)
    : first === "simulated" && second === "pay" && third ? <SimulatedPay key={third} id={third} />
    : first === "simulated" ? <SimulatedStripe />
    : first === "account" ? <AccountPage />
    : first === "admin" && me.admin ? <AdminPage />
    : <Page title="Nothing here"><p>This page doesn't exist. <a href="#/search">Go to search</a></p></Page>;

  return (
    <Ctx value={{ me, payments, reload }}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.querySelector<HTMLElement>("main h1")?.focus(); }}>Skip to content</a>
      <div className="shell">
        <aside className="rail">
          <p className="wordmark">Find the quote</p>
          <nav aria-label="Main">
            {NAV.map(([to, label, icon]) => (
              <a key={to} href={`#/${to}`} aria-current={first === to || (to === "billing" && first === "simulated") ? "page" : undefined}><Icon name={icon} /><span>{label}</span></a>
            ))}
            {me.admin && <a href="#/admin" aria-current={first === "admin" ? "page" : undefined}><Icon name="desk" /><span>Admin</span></a>}
          </nav>
          <a className="purse" href="#/billing">
            <strong>{me.left.toLocaleString("en")}</strong> {me.left === 1 ? "credit" : "credits"} left
            <span>{me.account.plan === "pro" ? "Pro plan" : "Free plan"}</span>
          </a>
        </aside>
        <main id="main">
          <Mode payments={payments} until={me.account.demo_until} />
          {note && <Notice tone="problem">{note}</Notice>}
          {page}
        </main>
      </div>
    </Ctx>
  );
}

export function Mode({ payments, until }: { payments: Payments | null; until?: string | null }) {
  return (
    <p className="mode">
      {payments === "simulated" && "Payments here are simulated: no card, no money. "}
      {payments === "stripe_test" && "Payments run in Stripe's test mode: test cards only, no money. "}
      {until && `This account is deleted on ${moment(until)}.`}
    </p>
  );
}
