import { useState } from "react";
import { ask, db } from "../api.ts";
import { Button, download, Loading, Notice, Page, Trouble, useAction, useLoad } from "../ui.tsx";

interface Kept {
  passage_id: number;
  note: string;
  created_at: string;
  passages: { position: number; speaker: string | null; said_at: string | null; body: string; transcript_id: string; transcripts: { title: string } };
}
const by = (k: Kept) => [k.passages.speaker, k.passages.said_at].filter(Boolean).join(", ");
export const markdown = (all: Kept[]) =>
  all.map((k) => `> ${k.passages.body.replace(/\n/g, "\n> ")}\n\n${[by(k), k.passages.transcripts.title].filter(Boolean).join(". ")}${k.note ? `\n\n${k.note}` : ""}`).join("\n\n---\n\n") + "\n";
/** A cell that starts like a formula would run in a spreadsheet, so it gets a quote in front. */
const cell = (s: string) => `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
export const csv = (all: Kept[]) =>
  "\uFEFF" + [["quote", "speaker", "time", "transcript", "note"], ...all.map((k) => [k.passages.body, k.passages.speaker ?? "", k.passages.said_at ?? "", k.passages.transcripts.title, k.note])].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

export function SavedPage() {
  const saved = useLoad(() => ask<Kept[]>(db.from("saved_passages").select("passage_id, note, created_at, passages(position, speaker, said_at, body, transcript_id, transcripts(title))").order("created_at", { ascending: false })), []);
  const all = saved.data;
  return (
    <Page title="Saved" aside={!!all?.length && (
      <div className="row tight">
        <Button tone="plain" onClick={() => download("quotes.md", "text/markdown", markdown(all))}>Export as text</Button>
        <Button tone="plain" onClick={() => download("quotes.csv", "text/csv", csv(all))}>Export as spreadsheet</Button>
      </div>
    )}>
      {saved.error && <Notice tone="problem">{saved.error}</Notice>}
      {!all ? !saved.error && <Loading text="Loading your quotes…" /> : !all.length ? (
        <div className="empty"><h2>No quotes saved yet</h2><p>Save a passage from a search or a transcript and it shows up here, ready to export.</p><a className="button main" href="#/search">Search</a></div>
      ) : all.map((k) => <Entry key={k.passage_id} k={k} removed={saved.reload} write={(note) => saved.set(all.map((x) => (x === k ? { ...x, note } : x)))} />)}
    </Page>
  );
}

/** The note lives in the list, so an export always holds what is on the screen. */
function Entry({ k, removed, write }: { k: Kept; removed: () => Promise<void>; write: (note: string) => void }) {
  const { note } = k;
  const [kept, setKept] = useState(k.note);
  const save = useAction(async () => {
    if (note === kept) return;
    await ask(db.from("saved_passages").update({ note }).eq("passage_id", k.passage_id));
    setKept(note);
  });
  const remove = useAction(async () => {
    await ask(db.from("saved_passages").delete().eq("passage_id", k.passage_id));
    await removed();
  });
  return (
    <article className="hit">
      <blockquote className="marked"><span>{k.passages.body}</span></blockquote>
      <p className="by">{by(k) || `Passage ${k.passages.position}`} <a href={`#/transcripts/${k.passages.transcript_id}?at=${k.passages.position}`}>{k.passages.transcripts.title}</a></p>
      <form className="note" onSubmit={(e) => { e.preventDefault(); void save.start(); }}>
        <label>Note<input value={note} maxLength={500} onChange={(e) => write(e.target.value)} onBlur={() => save.start()} placeholder="Where you want to use it" /></label>
        <span role="status">{save.busy ? "Saving…" : note !== kept ? "Not saved yet" : note ? "Saved" : ""}</span>
        <Button tone="quiet" busy={remove.busy} onClick={() => remove.start()}>Remove</Button>
      </form>
      <Trouble error={save.error ?? remove.error} />
    </article>
  );
}
