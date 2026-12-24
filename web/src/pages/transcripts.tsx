import { type FormEvent, useEffect, useMemo, useState } from "react";
import { ask, db, makeSearchable, Problem } from "../api.ts";
import { go, useMe } from "../app.tsx";
import { creditsFor, MAX_PASSAGES, parseTranscript } from "../parse.ts";
import { Button, count, day, Loading, Notice, Page, Trouble, useAction, useLoad } from "../ui.tsx";
import { Asked, SaveButton, useSaved } from "./passage.tsx";
import { forgetSearch, loadTranscripts } from "./search.tsx";

export function TranscriptsPage() {
  const { me } = useMe();
  const { data, error } = useLoad(loadTranscripts, []);
  const room = me.account.plan === "pro" ? 100 : 3;
  return (
    <Page title="Transcripts" aside={<a className="button main" href="#/transcripts/new">Add a transcript</a>}>
      {error ? <Notice tone="problem">{error}</Notice> : !data ? <Loading text="Loading your transcripts…" /> : !data.length ? (
        <div className="empty"><h2>No transcripts yet</h2><p>Paste one from any transcription tool. Names, times and subtitle files are understood.</p></div>
      ) : (
        <>
          <ul className="list">
            {data.map((t) => (
              <li key={t.id}>
                <a href={`#/transcripts/${t.id}`}>{t.title}</a>
                <span>{count(t.passages, "passage")}, added {day(t.created_at)}</span>
                <span className={t.done.size >= t.parts ? "state ok" : "state wait"}>{t.done.size >= t.parts ? "Searchable" : t.done.size ? `${t.done.size} of ${t.parts} parts searchable` : "Not searchable yet"}</span>
              </li>
            ))}
          </ul>
          <p className="small">{data.length} of {room} on the {me.account.plan === "pro" ? "Pro" : "Free"} plan.</p>
        </>
      )}
    </Page>
  );
}

export function AddPage() {
  const { me } = useMe();
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const passages = useMemo(() => parseTranscript(text), [text]);
  const speakers = [...new Set(passages.map((p) => p.speaker).filter((s) => s !== null))];
  const cost = creditsFor(passages.length);
  const add = useAction(async () => {
    if (!passages.length) throw new Problem("Paste the transcript first.");
    if (passages.length > MAX_PASSAGES) throw new Problem(`This has ${passages.length} passages; ${MAX_PASSAGES} is the most for one transcript. Split it in two.`);
    go(`/transcripts/${await ask<string>(db.rpc("add_transcript", { p_title: title.trim().slice(0, 200), p_passages: passages }))}`);
  });
  return (
    <Page title="Add a transcript">
      <form className="add" onSubmit={(e: FormEvent) => { e.preventDefault(); void add.start(); }}>
        <label>Title<input required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Interview with…" /></label>
        <label>Transcript
          <textarea required rows={16} value={text} onChange={(e) => setText(e.target.value)} placeholder={"[00:12] Host: How did it start?\n[00:15] Guest: By accident, really."} />
        </label>
        <label className="file">Or open a .txt, .srt or .vtt file
          <input type="file" accept=".txt,.srt,.vtt,text/plain,text/vtt" onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setText((await file.text()).slice(0, 600_000));
            if (!title) setTitle(file.name.replace(/\.\w+$/, ""));
          }} />
        </label>
        {passages.length > 0 && (
          <div className="preview" role="status">
            <p><strong>{count(passages.length, "passage")}</strong>{speakers.length > 0 && `, speakers: ${speakers.slice(0, 6).join(", ")}${speakers.length > 6 ? "…" : ""}`}. Making it searchable costs {count(cost, "credit")}; you have {me.left}.</p>
            <blockquote>{passages[0]!.speaker && <b>{passages[0]!.speaker}</b>} {passages[0]!.body.slice(0, 220)}{passages[0]!.body.length > 220 && "…"}</blockquote>
          </div>
        )}
        <Trouble error={add.error} />
        <div className="row"><Button type="submit" busy={add.busy}>Add transcript</Button><a className="button quiet" href="#/transcripts">Cancel</a></div>
        <p className="small">The search model reads English. This is a demo: don't paste anything confidential.</p>
      </form>
    </Page>
  );
}

interface Line {
  id: number;
  position: number;
  speaker: string | null;
  said_at: string | null;
  body: string;
  asked: string | null;
  asked_by: string | null;
}
export function ReadPage({ id, at }: { id: string; at: number | null }) {
  const { me, reload: reloadMe } = useMe();
  const saved = useSaved();
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [asking, setAsking] = useState(false);
  const page = useLoad(async () => {
    const [all, lines] = await Promise.all([loadTranscripts(), ask<Line[]>(db.from("passages").select("id, position, speaker, said_at, body, asked, asked_by").eq("transcript_id", id).order("position"))]);
    return { about: all.find((t) => t.id === id) ?? null, lines };
  }, [id]);
  useEffect(() => {
    if (page.data && at) document.getElementById(`p${at}`)?.scrollIntoView({ block: "center" });
  }, [page.data, at]);

  const index = useAction(async () => {
    const t = page.data!.about!;
    try {
      await makeSearchable(id, t.passages, t.done, (done, of) => setProgress([done, of]));
    } finally {
      setProgress(null);
      await Promise.all([page.reload(), reloadMe()]);
    }
  });
  const remove = useAction(async () => {
    await ask(db.from("transcripts").delete().eq("id", id));
    forgetSearch();
    go("/transcripts");
  });

  if (page.error) return <Page title="Transcript"><Notice tone="problem">{page.error}</Notice></Page>;
  if (!page.data) return <Page title="Transcript"><Loading text="Loading the transcript…" /></Page>;
  const { about, lines } = page.data;
  if (!about) return <Page title="Transcript not found"><p>It was deleted, or it belongs to someone else. <a href="#/transcripts">Your transcripts</a></p></Page>;
  const missing = about.parts - about.done.size;
  return (
    <Page title={about.title}>
      {missing > 0 && (
        <div className="todo-box">
          <div>
            <h2>{progress ? "Reading it for search" : about.done.size ? "Partly searchable" : "Not searchable yet"}</h2>
            <p>{progress ? `Part ${Math.min(progress[0] + 1, progress[1])} of ${progress[1]}. You can stay on this page; if it stops, it goes on from here.` : `The search model reads four passages per credit: ${count(missing, "credit")} for this one, and you have ${me.left}.`}</p>
          </div>
          {progress ? <progress max={progress[1]} value={progress[0]} aria-label="Parts read" /> : <Button busy={index.busy} onClick={() => index.start()}>{about.done.size ? "Finish it" : "Make it searchable"}</Button>}
        </div>
      )}
      <Trouble error={index.error} />
      {saved.error && <Notice tone="problem">{saved.error}</Notice>}
      <ol className="script">
        {lines.map((l, i) => (
          <li key={l.id} id={`p${l.position}`} className={l.position === at ? "here" : ""}>
            {l.asked && l.asked !== lines[i - 1]?.asked && <Asked by={l.asked_by} text={l.asked} />}
            <div className="who">{(l.asked || l.speaker !== lines[i - 1]?.speaker) && <b>{l.speaker}</b>}{l.said_at && <time>{l.said_at}</time>}</div>
            <blockquote className={saved.has(l.id) ? "marked" : ""}><span>{l.body}</span></blockquote>
            <SaveButton saved={saved} id={l.id} />
          </li>
        ))}
      </ol>
      <div className="row end">
        {asking ? (
          <><span>Delete it with its saved passages? Credits already used don't come back.</span><Button tone="danger" busy={remove.busy} onClick={() => remove.start()}>Delete transcript</Button><Button tone="quiet" onClick={() => setAsking(false)}>Keep it</Button></>
        ) : <Button tone="quiet" onClick={() => setAsking(true)}>Delete this transcript</Button>}
      </div>
      <Trouble error={remove.error} />
    </Page>
  );
}
