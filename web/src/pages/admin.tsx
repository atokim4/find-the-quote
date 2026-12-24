import { useState } from "react";
import { ask, db, type Story } from "../api.ts";
import { Loading, moment, Notice, Page, useLoad } from "../ui.tsx";
import { StoryView } from "./billing.tsx";

interface Line {
  user_id: string;
  plan: "free" | "pro";
  lock_reason: string | null;
  closing: boolean;
  synced_at: string | null;
  needs_attention: boolean;
}
const WHY: Record<string, string> = { payment_failed: "card declined", refunded: "refunded", ended: "subscription ended", not_paid_yet: "first payment open" };

export function AdminPage() {
  const list = useLoad(() => ask<Line[]>(db.rpc("admin_accounts")), []);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Page title="Admin">
      <p>Accounts that need a look come first. Pick one to read, in plain English, why it is locked and what was done about it.</p>
      {list.error ? <Notice tone="problem">{list.error}</Notice> : !list.data ? <Loading text="Loading accounts…" /> : (
        <div className="scroll">
          <table>
            <thead><tr><th scope="col">Account</th><th scope="col">Plan</th><th scope="col">State</th><th scope="col">Last compared</th></tr></thead>
            <tbody>
              {list.data.map((a) => (
                <tr key={a.user_id} className={open === a.user_id ? "picked" : ""}>
                  <td><button type="button" className="linky" aria-expanded={open === a.user_id} onClick={() => setOpen(open === a.user_id ? null : a.user_id)}>{a.user_id.slice(0, 8)}</button></td>
                  <td>{a.plan === "pro" ? "Pro" : "Free"}</td>
                  <td>{a.needs_attention && <strong className="flag">Needs a look</strong>} {a.closing ? "being deleted" : a.lock_reason ? WHY[a.lock_reason] : ""}</td>
                  <td>{a.synced_at ? moment(a.synced_at) : "never paid"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && <Detail key={open} id={open} />}
    </Page>
  );
}

function Detail({ id }: { id: string }) {
  const story = useLoad(() => ask<Story | null>(db.rpc("explain_account", { p_user: id })), [id]);
  return (
    <section className="block" aria-live="polite">
      <h2>Account {id.slice(0, 8)}</h2>
      {story.error ? <Notice tone="problem">{story.error}</Notice> : story.data ? <StoryView story={story.data} /> : <Loading text="Loading the history…" />}
    </section>
  );
}
