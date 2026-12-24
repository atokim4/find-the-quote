import { ask, db } from "../api.ts";
import { Button, say, useLoad } from "../ui.tsx";
import { useState } from "react";

/** The ids of everything the person saved, with a toggle that shows at once and is taken back if the server says no. */
export function useSaved() {
  const [problem, setProblem] = useState("");
  const load = useLoad(async () => new Set((await ask<{ passage_id: number }[]>(db.from("saved_passages").select("passage_id"))).map((r) => r.passage_id)), []);
  const toggle = async (id: number) => {
    if (!load.data) return;
    const had = load.data.has(id);
    const next = new Set(load.data);
    if (had) next.delete(id);
    else next.add(id);
    load.set(next);
    setProblem("");
    try {
      await ask(had ? db.from("saved_passages").delete().eq("passage_id", id) : db.from("saved_passages").insert({ passage_id: id, note: "" }));
    } catch (e) {
      setProblem(say(e));
      await load.reload();
    }
  };
  return { has: (id: number) => load.data?.has(id) ?? false, ready: !!load.data, toggle, error: problem || load.error };
}

export const SaveButton = ({ saved, id }: { saved: ReturnType<typeof useSaved>; id: number }) => (
  <Button tone="plain" aria-pressed={saved.has(id)} disabled={!saved.ready} onClick={() => saved.toggle(id)}>{saved.has(id) ? "Saved" : "Save"}</Button>
);

export const Asked = ({ by, text }: { by: string | null; text: string }) => <p className="asked">{by && <b>{by}</b>} {text}</p>;
