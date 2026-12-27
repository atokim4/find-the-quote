import { type FormEvent, useState } from "react";
import { ask, call, db } from "../api.ts";
import { go, useMe } from "../app.tsx";
import { Button, download, moment, Page, Trouble, useAction, useLoad } from "../ui.tsx";
import { forgetSearch } from "./search.tsx";

const PHRASE = "delete my account";

export function AccountPage() {
  const { me, payments } = useMe();
  const user = useLoad(async () => (await db.auth.getSession()).data.session?.user.email ?? "", []);
  const [typed, setTyped] = useState("");
  const leave = async () => {
    forgetSearch();
    await db.auth.signOut({ scope: "local" });
  };
  const out = useAction(async () => {
    go("/");
    await leave();
  });
  const copy = useAction(async () => download("find-the-quote-export.json", "application/json", JSON.stringify(await ask(db.rpc("export_my_data")), null, 2)));
  const remove = useAction(async () => {
    const { state } = await call<{ state: "deleted" | "in_progress" }>("account", { action: "delete", confirm: PHRASE });
    go(state === "deleted" ? "/gone" : "/closing");
    await leave();
  });
  return (
    <Page title="Account" aside={<Button tone="plain" busy={out.busy} onClick={() => out.start()}>Sign out</Button>}>
      {user.data?.startsWith("demo-") ? <p>This is a throwaway demo account. It is deleted with everything in it on {moment(me.account.demo_until!)}, and once you sign out you can't get back in.</p> : <p>Signed in as {user.data}. {me.account.demo_until && `Nothing here is kept for long: the account is deleted on ${moment(me.account.demo_until)}. `}This demo sends no email, so a forgotten password can't be reset.</p>}
      <section className="block">
        <h2>Take your data with you</h2>
        <p>One file with your transcripts, saved passages, credits, AI calls and the history of your plan.</p>
        <Button tone="plain" busy={copy.busy} onClick={() => copy.start()}>Download my data</Button>
        <Trouble error={copy.error} />
      </section>
      <section className="block">
        <h2>Delete the account</h2>
        <p>A running subscription is cancelled first. Deleting gives no money back by itself: if you are in a cooling-off period, <a href="#/billing/cancel">cancel and get your refund</a> first. Then your transcripts, quotes and login are deleted. If a step fails on our side, it is finished automatically.{payments === "stripe_test" && " Stripe keeps its own record of test payments."}</p>
        <form className="row" onSubmit={(e: FormEvent) => { e.preventDefault(); void remove.start(); }}>
          <label>Type “{PHRASE}”<input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
          <Button type="submit" tone="danger" busy={remove.busy} disabled={typed.trim().toLowerCase() !== PHRASE}>Delete my account</Button>
        </form>
        <Trouble error={remove.error} />
      </section>
    </Page>
  );
}
