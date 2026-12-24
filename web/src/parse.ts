// Turns pasted text into passages: "Ann: …", "[00:12:03] Ann: …", Otter-style header lines, SRT/VTT cues or plain paragraphs.
export interface Passage {
  speaker: string | null;
  said_at: string | null;
  body: string;
  /** The short question this passage answers. Read together with it, shown above it, never a result by itself. */
  asked: string | null;
  asked_by: string | null;
}
/** Long enough to carry a thought, short enough to be a quote. The model reads about 1,500 characters at most. */
export const AIM = 700;
export const MAX_PASSAGES = 400;
export const PER_CREDIT = 4;
export const creditsFor = (passages: number) => Math.ceil(passages / PER_CREDIT);

const TIME = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
const CUE = new RegExp(`^(${TIME})[.,]\\d{3}\\s+-->`);
const TURN = new RegExp(`^[\\[(]?(${TIME})?(?:[.,]\\d+)?[\\])]?\\s*(?:-\\s*)?([\\p{L}][\\p{L}\\p{N} .'’-]{0,40}?)(?:\\s*[\\[(](${TIME})[\\])])?:\\s+(.+)$`, "u");
const HEADER = new RegExp(`^([\\p{L}][\\p{L}\\p{N} .'’-]{0,40}?)\\s+[\\[(]?(${TIME})[\\])]?$`, "u");
const ALONE = /^([\p{L}][\p{L}\p{N} .'’-]{0,40}):$/u;
const STAMPED = new RegExp(`^[\\[(]?(${TIME})(?:[.,]\\d+)?[\\])]?\\s+(.+)$`);

/** "The truth is: I left" is no speaker. A name is short, and it comes back or has a time next to it. */
function speakersIn(lines: string[]): Set<string> {
  const seen = new Map<string, number>();
  for (const line of lines) {
    const [, before, name, after] = TURN.exec(line) ?? [];
    if (name && name.split(/\s+/).length <= 4) seen.set(name, (seen.get(name) ?? 0) + (before || after ? 2 : 1));
  }
  return new Set([...seen].filter(([, n]) => n > 1).map(([name]) => name));
}

/** Cuts at the ends of sentences where possible, else at a space, else anywhere. */
export function cut(text: string, max = AIM): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
    const at = sentence > max / 3 ? sentence + 1 : head.lastIndexOf(" ") > max / 3 ? head.lastIndexOf(" ") : max;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function parseTranscript(text: string): Passage[] {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/<[^>]{1,60}>/g, "").trim());
  const names = speakersIn(lines);
  const turns: Passage[] = [];
  let speaker: string | null = null, time: string | null = null, open = false;
  const add = (body: string) => {
    const last = turns.at(-1);
    if (last && open && last.speaker === speaker && last.body.length + body.length < AIM) last.body += ` ${body}`;
    else turns.push({ speaker, said_at: time, body, asked: null, asked_by: null });
    open = true;
  };
  lines.forEach((line, i) => {
    if (!line) {
      if (!speaker) open = false; // plain paragraphs stay apart; a named speaker may go on after an empty line
      return;
    }
    if (/^WEBVTT\b/.test(line) || /^\d+$/.test(line) && CUE.test(lines[i + 1] ?? "")) return;
    const cue = CUE.exec(line);
    if (cue) {
      time = cue[1]!;
      open = turns.length > 0; // cues cut sentences in half, so they are joined again
      return;
    }
    const header = HEADER.exec(line);
    if (header && lines[i + 1]) {
      if (header[1] !== speaker) open = false;
      speaker = header[1]!;
      time = header[2]!;
      return;
    }
    const alone = ALONE.exec(line);
    if (alone && lines[i + 1] && alone[1]!.split(/\s+/).length <= 4) {
      if (alone[1] !== speaker) open = false;
      speaker = alone[1]!;
      time = null;
      return;
    }
    const turn = TURN.exec(line);
    if (turn && names.has(turn[2]!)) {
      if (turn[2] !== speaker) open = false;
      speaker = turn[2]!;
      time = turn[1] ?? turn[3] ?? null;
      add(turn[4]!);
      return;
    }
    const stamped = STAMPED.exec(line);
    if (stamped) {
      time = stamped[1]!;
      add(stamped[2]!);
    } else add(line);
  });
  // On its own, "And the money?" beats every answer about money. So a short question goes with the answer that follows it.
  const kept: Passage[] = [];
  turns.forEach((t, i) => {
    const next = turns[i + 1];
    if (next && t.speaker && next.speaker && next.speaker !== t.speaker && t.body.length <= 250 && t.body.endsWith("?") && !t.asked) Object.assign(next, { asked: t.body, asked_by: t.speaker });
    else kept.push(t);
  });
  return kept.flatMap((t) => cut(t.body).map((body) => ({ ...t, body })));
}
