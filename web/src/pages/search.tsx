import { type FormEvent, useRef, useState } from "react";
import { ask, callAi, db, type Hit, indexedParts } from "../api.ts";
import { addSamples, useMe } from "../app.tsx";
import { creditsFor } from "../parse.ts";
import { Button, count, Loading, Notice, Page, Place, Trouble, useAction, useLoad } from "../ui.tsx";
import { Asked, SaveButton, useSaved } from "./passage.tsx";

interface Listed {
  id: string;
  title: string;
  created_at: string;
  passages: number;
}
export async function loadTranscripts() {
  const [list, parts] = await Promise.all([ask<Listed[]>(db.from("transcripts").select("id, title, created_at, passages").order("created_at", { ascending: false })), indexedParts()]);
  return list.map((t) => ({ ...t, parts: creditsFor(t.passages), done: parts.get(t.id) ?? new Set<number>() }));
}

const IDEAS = ["feeling lonely at work", "learning the hard way", "a relative who disapproved"];
// The last answer stays while the person looks at a transcript and comes back.
let last: { query: string; hits: Hit[] } | null = null;
export const forgetSearch = () => void (last = null);

export function SearchPage() {
  const { me, reload } = useMe();
  const list = useLoad(loadTranscripts, []);
  const saved = useSaved();
  const [query, setQuery] = useState(last?.query ?? "");
  const [where, setWhere] = useState("");
  const [found, setFound] = useState(last);
  const [step, setStep] = useState("");
  const retry = useRef<{ input: string; key: string } | null>(null);

  const search = useAction(async (text: string) => {
    const wanted = text.trim();
    const input = JSON.stringify([wanted, where]);
    // Same question after an error: same key, so an answer we paid for but never saw comes back for free.
    if (retry.current?.input !== input) retry.current = { input, key: crypto.randomUUID() };
    const { hits } = await callAi<{ hits: Hit[] }>({ action: "search", key: retry.current.key, query: wanted, transcript_id: where || null });
    retry.current = null;
    setFound((last = { query: wanted, hits }));
    void reload();
  });
  const samples = useAction(async () => {
    try {
      await addSamples(setStep);
    } finally {
      setStep("");
      await Promise.all([list.reload(), reload()]);
    }
  });

  const ready = list.data?.filter((t) => t.done.size > 0) ?? [];
  const waiting = list.data?.filter((t) => t.done.size < t.parts) ?? [];
  if (list.error) return <Page title="Search"><Notice tone="problem">{list.error}</Notice></Page>;
  if (!list.data) return <Page title="Search"><Loading text="Loading your transcripts…" /></Page>;
  if (!ready.length)
    return (
      <Page title="Search">
        <div className="empty">
          <h2>{waiting.length ? "One more step before you can search" : "Nothing to search yet"}</h2>
          <p>{waiting.length ? `“${waiting[0]!.title}” still has to be read by the search model.` : "Add a transcript of your own, or start with two short sample interviews."}</p>
          {step ? <Loading text={`${step}…`} /> : (
            <div className="row">
              {waiting.length ? <a className="button main" href={`#/transcripts/${waiting[0]!.id}`}>Open it</a> : <a className="button main" href="#/transcripts/new">Add a transcript</a>}
              {!waiting.length && <Button tone="plain" busy={samples.busy} onClick={() => samples.start()}>Use the samples</Button>}
            </div>
          )}
          <Trouble error={samples.error} />
        </div>
      </Page>
    );

  return (
    <Page title="Search">
      <form className="ask" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); void search.start(query); }}>
        <label htmlFor="q">Describe what was said</label>
        <div className="ask-row">
          <input id="q" type="search" minLength={3} maxLength={300} required value={query} onChange={(e) => setQuery(e.target.value)} placeholder="the moment she decided to leave" autoComplete="off" />
          <Button type="submit" busy={search.busy}>{search.busy ? "Searching…" : "Search"}</Button>
        </div>
        <div className="ask-foot">
          <label>In <select value={where} onChange={(e) => setWhere(e.target.value)}><option value="">all transcripts</option>{ready.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
          <span>One search costs one credit. You have {me.left.toLocaleString("en")}.</span>
        </div>
      </form>
      <Trouble error={search.error} />
      {!found && (
        <div className="ideas">
          <p>For example</p>
          {IDEAS.map((i) => <button key={i} type="button" className="idea" disabled={search.busy} onClick={() => { setQuery(i); void search.start(i); }}>{i}</button>)}
        </div>
      )}
      <div aria-live="polite" className="sr">{found && !search.busy ? count(found.hits.length, "passage") + " found" : ""}</div>
      {found && (
        <section className={search.busy ? "hits stale" : "hits"} aria-label="Results">
          <h2>{found.hits.length ? <>Closest to <q>{found.query}</q></> : "No passages found"}</h2>
          {!found.hits.length && <p>The transcripts you picked have no searchable text left. Try “all transcripts”.</p>}
          {found.hits.map((h) => (
            <article key={h.id} className="hit">
              {h.asked && <Asked by={h.asked_by} text={h.asked} />}
              <blockquote className={saved.has(h.id) ? "marked" : ""}><span>{h.body}</span></blockquote>
              <p className="by">{[h.speaker, h.said_at].filter(Boolean).join(", ") || `Passage ${h.position}`} <span>{h.title}</span></p>
              <Place at={h.position} of={h.passages} others={found.hits.filter((o) => o.transcript_id === h.transcript_id && o.id !== h.id).map((o) => o.position)} />
              <div className="row tight">
                <SaveButton saved={saved} id={h.id} />
                <CopyButton text={`“${h.body}”${h.speaker ? ` ${h.speaker}` : ""}${h.said_at ? ` (${h.said_at})` : ""}`} />
                <a className="button quiet" href={`#/transcripts/${h.transcript_id}?at=${h.position}`}>Read around it</a>
              </div>
            </article>
          ))}
          {saved.error && <Notice tone="problem">{saved.error}</Notice>}
        </section>
      )}
      {waiting.length > 0 && <p className="small">Not searchable yet: {waiting.map((t, i) => <span key={t.id}>{i > 0 && ", "}<a href={`#/transcripts/${t.id}`}>{t.title}</a></span>)}</p>}
    </Page>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"" | "Copied" | "Copying is blocked here">("");
  return (
    <Button tone="quiet" onClick={() => navigator.clipboard.writeText(text).then(() => setState("Copied"), () => setState("Copying is blocked here"))} onBlur={() => setState("")}>
      <span role="status">{state || "Copy quote"}</span>
    </Button>
  );
}
