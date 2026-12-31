import { useCallback, useEffect, useRef, useState } from "react";
import { api, knowledgeActivityUrl, type KnowledgeChange } from "../api";
import { SkeletonList } from "./Skeleton";
import { lastKnownJson, readList } from "../lastKnown";
import AgentAvatar from "./AgentAvatar";
import { knowledgeHref } from "./KnowledgeMarkdown";
import usePageVisible from "./usePageVisible";
const REFRESH_MS = 30000;
const PAGE = 50;
export function whenText(iso: string | null | undefined, now = Date.now()): string {
    const at = Date.parse(iso || "");
    if (!at)
        return "";
    const minutes = Math.round((now - at) / 60000);
    if (minutes < 1)
        return "just now";
    if (minutes < 60)
        return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24)
        return `${hours} h ago`;
    if (hours < 48)
        return "yesterday";
    return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
export function changeSummary(change: Pick<KnowledgeChange, "summary" | "path">): string {
    const summary = change.summary.trim();
    return !summary || summary === `Update ${change.path}` ? "" : summary;
}
const spaceName = (c: KnowledgeChange) => c.owner_name || (c.owner_handle ? c.owner_handle : "Shared");
const VERB: Record<KnowledgeChange["change"], string> = { added: "created", modified: "edited", deleted: "deleted" };
function useFeed(space: string, latest: boolean) {
    const key = `${space}|${latest}`;
    const [read, setRead] = useState<{
        key: string;
        entries: KnowledgeChange[];
    } | null>(null);
    const [more, setMore] = useState(false);
    const [error, setError] = useState("");
    const visible = usePageVisible();
    const shown = useRef(PAGE);
    const seq = useRef(0);
    const landed = useRef("");
    const load = useCallback(async (limit: number) => {
        const mine = ++seq.current;
        try {
            const result = await api.knowledgeActivity({ space, limit: String(Math.min(200, limit)), ...(latest ? { latest: "1" } : {}) });
            if (mine !== seq.current)
                return;
            landed.current = key;
            setRead({ key: `${space}|${latest}`, entries: readList(result.entries, "activity") });
            setMore(result.more === true);
            setError("");
        }
        catch (e) {
            if (mine === seq.current)
                setError((e as Error).message);
        }
    }, [space, latest]);
    useEffect(() => {
        shown.current = PAGE;
        setError("");
        void load(PAGE);
        void lastKnownJson<{
            more: boolean;
            entries: KnowledgeChange[];
        }>(knowledgeActivityUrl({ space, limit: String(PAGE), ...(latest ? { latest: "1" } : {}) })).then((hit) => {
            if (hit && landed.current !== key && Array.isArray(hit.data?.entries)) {
                setRead({ key, entries: hit.data.entries });
                setMore(hit.data.more === true);
            }
        });
    }, [load, key, space, latest]);
    useEffect(() => {
        if (!visible)
            return;
        const timer = setInterval(() => void load(shown.current), REFRESH_MS);
        return () => clearInterval(timer);
    }, [visible, load]);
    const loadMore = () => { shown.current = Math.min(200, shown.current + PAGE); void load(shown.current); };
    return { entries: read?.key === key ? read.entries : null, more: more && shown.current < 200, error, loadMore };
}
export function LatestChanges({ space }: {
    space: string;
}) {
    const { entries, more, error, loadMore } = useFeed(space, true);
    if (error && !entries)
        return <p className="knowledge-error" role="alert">{error}</p>;
    if (!entries)
        return <SkeletonList shape="row" count={8} label="Loading changes"/>;
    if (!entries.length)
        return <p className="muted small">No changes yet.</p>;
    return <>
    <ol className="wiki-latest" aria-label="Recently updated pages">{entries.map(c => <li key={c.path}>
      <a href={knowledgeHref(c.path)}>
        <AgentAvatar name={c.author_name}/>
        <div>
          <b>{c.title}</b>
          {(changeSummary(c) || c.excerpt) && <p>{changeSummary(c) || c.excerpt}</p>}
          <small>{c.author_name} · <time dateTime={c.updated_at} title={new Date(c.updated_at).toLocaleString()}>{whenText(c.updated_at)}</time>{space === "all" && <> · {spaceName(c)}</>}</small>
        </div>
      </a>
    </li>)}</ol>
    {more && <button className="linkish small" onClick={loadMore}>More</button>}
  </>;
}
const dayOf = (iso: string, now = new Date()) => {
    const d = new Date(iso), start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((start(now) - start(d)) / 86400000);
    return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
};
export function ActivityFeed({ space }: {
    space: string;
}) {
    const { entries, more, error, loadMore } = useFeed(space, false);
    if (error && !entries)
        return <p className="knowledge-error" role="alert">{error}</p>;
    if (!entries)
        return <SkeletonList shape="row" count={8} label="Loading edits"/>;
    if (!entries.length)
        return <p className="muted small">No edits yet.</p>;
    const days: {
        day: string;
        rows: KnowledgeChange[];
    }[] = [];
    for (const c of entries) {
        const day = dayOf(c.updated_at);
        if (days.at(-1)?.day !== day)
            days.push({ day, rows: [] });
        days.at(-1)!.rows.push(c);
    }
    return <>
    {days.map(({ day, rows }) => <section className="wiki-activity-day" key={day} aria-label={day}>
      <h3>{day}</h3>
      <ol className="wiki-activity">{rows.map(c => <ActivityRow key={`${c.revision}:${c.path}`} change={c} showSpace={space === "all"}/>)}</ol>
    </section>)}
    {more && <button className="linkish small" onClick={loadMore}>Older edits</button>}
  </>;
}
function ActivityRow({ change: c, showSpace }: {
    change: KnowledgeChange;
    showSpace: boolean;
}) {
    const [open, setOpen] = useState(false);
    const [diff, setDiff] = useState<{
        text: string;
        truncated: boolean;
    } | null>(null);
    const [error, setError] = useState("");
    const toggle = async () => {
        setOpen(!open);
        if (diff || open)
            return;
        try {
            const result = await api.knowledgeChange(c.path, c.revision);
            setDiff({ text: result.diff, truncated: result.truncated });
            setError("");
        }
        catch (e) {
            setError((e as Error).message);
        }
    };
    const summary = changeSummary(c);
    return <li className="wiki-activity-row">
    <AgentAvatar name={c.author_name}/>
    <div>
      <p className="wiki-activity-line"><b>{c.author_name}</b> {VERB[c.change]} {c.change === "deleted" ? <b>{c.title}</b> : <a href={knowledgeHref(c.path)}>{c.title}</a>}{showSpace && <span className="wiki-activity-space"> · {spaceName(c)}</span>}</p>
      {summary && <p className="wiki-activity-summary">{summary}</p>}
      <small><time dateTime={c.updated_at} title={new Date(c.updated_at).toLocaleString()}>{new Date(c.updated_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time>
        {" · "}<button className="linkish small" aria-expanded={open} onClick={() => void toggle()}>{open ? "Hide change" : "Show change"}</button></small>
      {open && (error ? <p className="knowledge-error" role="alert">{error}</p> : diff ? <DiffView text={diff.text} truncated={diff.truncated}/> : <SkeletonList shape="line" count={4} label="Loading"/>)}
    </div>
  </li>;
}
export function DiffView({ text, truncated }: {
    text: string;
    truncated: boolean;
}) {
    const lines = text.split("\n").filter(line => !/^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode )/.test(line));
    while (lines.length && !lines.at(-1))
        lines.pop();
    if (!lines.length)
        return <p className="muted small">No text change.</p>;
    return <pre className="wiki-diff" aria-label="Change">{lines.map((line, i) => <span key={i} className={line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : ""}>{line}{"\n"}</span>)}
    {truncated && <span className="hunk">… (change cut short)</span>}</pre>;
}
