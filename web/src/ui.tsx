import { type ButtonHTMLAttributes, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Problem } from "./api.ts";

const PATHS = {
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM16.2 16.2 21 21",
  file: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  mark: "M4 20h7M14.5 4.5l5 5L11 18l-5 .5.5-5z",
  card: "M3 6h18v12H3zM3 10h18M7 15h4",
  person: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM5 20c.6-3.6 3.4-5.5 7-5.5s6.4 1.9 7 5.5",
  desk: "M4 5h16M4 12h16M4 19h16M8 3v4M15 10v4M10 17v4",
} as const;
export const Icon = ({ name }: { name: keyof typeof PATHS }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>
);

export const say = (e: unknown) => (e instanceof Problem ? e.message : "Something went wrong. Reload the page and try again.");

/** Runs something once at a time and keeps its error. */
export function useAction<A extends unknown[]>(run: (...args: A) => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; code: string } | null>(null);
  const running = useRef(false);
  const start = async (...args: A) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await run(...args);
    } catch (e) {
      setError({ text: say(e), code: e instanceof Problem ? e.code : "" });
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { start, busy, error, clear: () => setError(null) };
}

/** Loads when the page opens and on demand; an answer that comes too late is ignored. */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const latest = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const fetcher = useCallback(load, deps);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const data = await fetcher();
      if (mine === latest.current) setState({ data });
    } catch (e) {
      if (mine === latest.current) setState((s) => ({ ...s, error: say(e) }));
    }
  }, [fetcher]);
  useEffect(() => {
    setState({});
    void reload();
    return () => void latest.current++;
  }, [reload]);
  return { ...state, reload, set: (data: T) => setState({ data }) };
}

export function Button({ busy, tone = "main", children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; tone?: "main" | "plain" | "quiet" | "danger" }) {
  return (
    <button type="button" {...rest} className={`button ${tone} ${rest.className ?? ""}`} disabled={busy || rest.disabled} aria-busy={busy || undefined}>
      {children}
    </button>
  );
}

export const Notice = ({ tone = "info", children }: { tone?: "info" | "problem" | "good"; children: ReactNode }) => (
  <div className={`notice ${tone}`} role={tone === "problem" ? "alert" : "status"}>{children}</div>
);

export const Trouble = ({ error }: { error: { text: string; code: string } | null }) =>
  error && (
    <Notice tone="problem">
      {error.text} {error.code === "no_credits" && <a href="#/billing">See credits and plans</a>}
    </Notice>
  );

export const Loading = ({ text }: { text: string }) => <p className="loading" role="status">{text}</p>;

export function Page({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · Find the quote`;
    heading.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [title]);
  return (
    <>
      <header className="page-head">
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        {aside}
      </header>
      {children}
    </>
  );
}

/** Where in the interview a passage sits: a line as long as the interview, a mark for this passage, ticks for the others found. */
export function Place({ at, of, others = [] }: { at: number; of: number; others?: number[] }) {
  const left = (n: number) => `${((n - 0.5) / of) * 100}%`;
  const words = at <= of / 3 ? "early in the interview" : at <= (of * 2) / 3 ? "in the middle" : "near the end";
  return (
    <div className="place" role="img" aria-label={`Passage ${at} of ${of}, ${words}`}>
      {others.map((o) => <i key={o} style={{ left: left(o) }} />)}
      <b style={{ left: left(at) }} />
    </div>
  );
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });
const MOMENT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
export const day = (iso: string) => DAY.format(new Date(iso));
export const moment = (iso: string) => MOMENT.format(new Date(iso));
export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
export const dollars = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

export function download(name: string, type: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
