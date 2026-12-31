import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import OpenInPanel from "./OpenInPanel";
import { useLiveRead } from "../liveRead";
import { useLedgerRevision, useUpdatesRevision } from "../live";
import { ownerRequest, SettingsError, knownRejection } from "../settingsApi";
import { forYouHref } from "../homeRoute";
import { accountViews, cardSplit, displayTime } from "../subscriptionAccounts";
import { HiddenAccounts, SimpleSubscriptionCard } from "./SubscriptionCard";
import { subscriptionApi } from "../subscriptionApi";
import { FOR_YOU_API, FOR_YOU_CHANGED, FOR_YOU_UPDATES_API, type ForYouListing, type ForYouQuestion, type UpdatesListing } from "./ForYou";
import ForYouReply, { Attachments, turnEntries, waitsFor } from "./ForYouAnswer";
import Icon, { type IconName } from "./Icon";
import LongText from "./LongText";
import { SkeletonList } from "./Skeleton";
import AgentAvatar from "./AgentAvatar";
import ImageLink from "./ImageLink";
import DocumentLink from "./DocumentLink";
import Modal from "./Modal";
import { api, ApiError, type KnowledgePage, type ResidentChat } from "../api";
import { copyText } from "../copy";
import { cachedNotePage, cachedNotes, readNotePage, readNotes, rememberNotePage, rememberSavedNote, type NoteRow, type NotesScope } from "../notesRead";
import { AutoformatCancelled, autoformatAvailable, autoformatText, handOffEdit, handOffNote, saveNewNote } from "../wikiNotes";
import usePageVisible from "./usePageVisible";
import { knowledgeHref } from "./knowledgeLinks";
import { residentHandle } from "../homeRoute";
import { fileSize, galleryItems, type GalleryItem } from "../chatGallery";
import ShortcutTileView from "./ShortcutTile";
import "./ChatStatusPanel.css";
const unavailable = (error: unknown, label: string) => knownRejection(error)?.status === 404
    ? "Not available on this hub." : `${label} could not be loaded.`;
function useSummaryRead<T>(load: (signal: AbortSignal) => Promise<T>, live: boolean, revision: number | string | null, changed: number) {
    const [data, setData] = useState<T | null>(null), [error, setError] = useState<unknown>(null);
    const loader = useRef(load);
    loader.current = load;
    useEffect(() => {
        if (!live)
            return;
        let stopped = false, latest = 0, abort: AbortController | null = null;
        const read = async () => {
            const mine = ++latest;
            abort?.abort();
            const controller = new AbortController();
            abort = controller;
            const timeout = setTimeout(() => controller.abort(), 20000);
            try {
                const next = await loader.current(controller.signal);
                if (!stopped && mine === latest) {
                    setData(next);
                    setError(null);
                }
            }
            catch (failure) {
                if (!stopped && mine === latest)
                    setError(failure);
            }
            finally {
                clearTimeout(timeout);
            }
        };
        void read();
        const timer = setInterval(() => void read(), 60000);
        return () => { stopped = true; abort?.abort(); clearInterval(timer); };
    }, [live, revision, changed]);
    return { data, error, loading: !data && !error };
}
const answeredLabel = (sent: {
    option: string | null;
    text: string;
    files: number;
    secret: boolean;
}) => [sent.option === "your_call" ? "Your call" : sent.option === "dismissed" ? "Dismissed" : sent.option, sent.text, sent.files ? `${sent.files} file${sent.files === 1 ? "" : "s"}` : "", sent.secret ? "a secret saved to Logins" : ""]
    .filter(Boolean).join(" · ");
function EarlierTurns({ q }: {
    q: ForYouQuestion;
}) {
    const [all, setAll] = useState(false);
    const entries = turnEntries(q).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (!entries.length)
        return null;
    const hidden = all ? 0 : Math.max(0, entries.length - 2);
    return <div className="chat-status-turns">
    {hidden > 0 && <button type="button" className="linkish small chat-status-turns-more" onClick={() => setAll(true)}>Show {hidden} earlier</button>}
    <ol aria-label="Earlier in this conversation">{entries.slice(hidden).map((h, i) => <li key={`${h.at}.${i}`} className={h.self ? "self" : undefined}>
      <span className="chat-status-turn-who"><b>{h.who}</b><time dateTime={h.at} title={new Date(h.at).toLocaleString()}>{displayTime(h.at, Date.now())}</time>
        {!!h.files?.length && <span>{h.files.length} file{h.files.length === 1 ? "" : "s"}</span>}</span>
      {h.body && <LongText text={h.body} label={h.self ? "your answer" : "earlier question"}/>}
    </li>)}</ol>
  </div>;
}
function RequestCard({ q, csrf, stamp }: {
    q: ForYouQuestion;
    csrf: string | null;
    stamp: (at: string) => JSX.Element;
}) {
    const [answered, setAnswered] = useState<string | null>(null);
    return <article className="chat-status-card">
    <header><AgentAvatar name={q.asker.name}/><b>{q.asker.name}</b>{stamp(q.asked_at ?? q.created_at)}{q.urgent && <span className="chat-status-warning">Urgent</span>}</header>
    <EarlierTurns q={q}/>
    {(q.turn ?? 0) > 0 && <span className="chat-status-followup muted">Follow-up</span>}
    <a className="chat-status-title" href={forYouHref(q.id)}>{q.question}</a>
    {q.context && <LongText text={q.context} label="request context"/>}
    {q.waits_for_siteowner && <p className="chat-status-waits">Waits for you: silence is never a yes for {waitsFor(q.reason)}.</p>}
    {!!q.attachments?.length && <Attachments items={q.attachments}/>}
    {answered !== null ? <p className="chat-status-answered" role="status">Answered{answered ? `: ${answered}` : ""}</p>
            : csrf ? <ForYouReply q={q} csrf={csrf} compact onSent={sent => setAnswered(answeredLabel(sent))} onConflict={() => window.dispatchEvent(new Event(FOR_YOU_CHANGED))}/>
                : <a className="chat-status-elsewhere muted small" href={forYouHref(q.id)}>Answer on the For you page</a>}
    {csrf && <a className="chat-status-elsewhere chat-status-more muted small" href={forYouHref(q.id)}>Open on the For you page<span aria-hidden="true"> →</span></a>}
  </article>;
}
function ForYouSummary({ live }: {
    live: boolean;
}) {
    const ledger = useLedgerRevision(), news = useUpdatesRevision();
    const [changed, setChanged] = useState(0);
    useEffect(() => {
        if (!live)
            return;
        const bump = () => setChanged(n => n + 1);
        window.addEventListener(FOR_YOU_CHANGED, bump);
        return () => window.removeEventListener(FOR_YOU_CHANGED, bump);
    }, [live]);
    const questions = useSummaryRead(async (signal) => {
        const data = await ownerRequest<ForYouListing>("?state=open&limit=100", "GET", undefined, undefined, FOR_YOU_API, signal);
        if (!Array.isArray(data?.questions))
            throw new SettingsError(502, {});
        return data;
    }, live, ledger, changed);
    const updates = useSummaryRead(async (signal) => {
        const data = await ownerRequest<UpdatesListing>("?state=unseen,seen&limit=50&view=lines", "GET", undefined, undefined, FOR_YOU_UPDATES_API, signal);
        if (!Array.isArray(data?.updates))
            throw new SettingsError(502, {});
        return data;
    }, live, news, changed);
    const open = [...(questions.data?.questions ?? [])].filter(q => q.state === "open")
        .sort((a, b) => Number(b.urgent) - Number(a.urgent) || (b.asked_at ?? b.created_at).localeCompare(a.asked_at ?? a.created_at));
    const recent = [...(updates.data?.updates ?? [])].sort((a, b) => (b.correction?.created_at ?? b.created_at).localeCompare(a.correction?.created_at ?? a.created_at) || b.id - a.id);
    const faults = recent.filter(u => u.category === "fleet-checkin");
    const newsItems = recent.filter(u => u.category !== "fleet-checkin");
    const stamp = (at: string) => <time dateTime={at} title={new Date(at).toLocaleString()}>{displayTime(at, Date.now())}</time>;
    return <>
    <section className="chat-status-section" aria-label="Requests">
      <header><h2>Requests</h2><a href={forYouHref()}>All requests</a></header>
      {!!questions.error && <p role="alert">{unavailable(questions.error, "Requests")}</p>}
      {questions.loading && <div><p>Loading requests…</p><SkeletonList shape="line" count={2} label="Loading requests"/></div>}
      {questions.data && updates.data && !open.length && !faults.length && <p className="muted">No open requests.</p>}
      
      {open.map(q => <RequestCard key={`${q.id}.${q.turn ?? 0}`} q={q} csrf={questions.data?.csrf_token ?? null} stamp={stamp}/>)}
      {faults.map(u => <article className="chat-status-card" key={`fault-${u.id}`}>
        <header><AgentAvatar name={u.sender.name}/><b>{u.sender.name}</b>{stamp(u.correction?.created_at ?? u.created_at)}{u.urgent && <span className="chat-status-warning">Urgent</span>}</header>
        <a className="chat-status-title" href={forYouHref(undefined, "updates", u.id)}>{u.urgent ? "Fleet alert" : u.fleet_faults?.length ? "Fleet fault" : "Fleet report"}</a>
        <LongText text={(u.fleet_faults?.join("\n") || u.correction?.body || u.body).replace(/^Needs you\s*\n/m, "")} label="fleet fault"/>
      </article>)}
    </section>
    <section className="chat-status-section chat-status-after" aria-label="Updates">
      <header><h2>Updates</h2><a href={forYouHref(undefined, "updates")}>All updates</a></header>
      {!!updates.error && <p role="alert">{unavailable(updates.error, "Updates")}</p>}
      {updates.loading && <div><p>Loading updates…</p><SkeletonList shape="line" count={2} label="Loading updates"/></div>}
      {updates.data && !newsItems.length && <p className="muted">No recent updates.</p>}
      {newsItems.map(u => <article className="chat-status-card" key={u.id}>
        <header><AgentAvatar name={u.sender.name}/><b>{u.sender.name}</b>{stamp(u.correction?.created_at ?? u.created_at)}{u.urgent && <span className="chat-status-warning">Urgent</span>}{u.correction && <span>Corrected</span>}</header>
        <a className="chat-status-title" href={forYouHref(undefined, "updates", u.id)}>{u.correction?.title ?? u.title}</a>
        <LongText text={u.correction?.body ?? u.body} label="update"/>
      </article>)}
    </section>
  </>;
}
function SubscriptionSummary({ live }: {
    live: boolean;
}) {
    const status = useLiveRead("chat:subscriptions", () => subscriptionApi.status(), { active: live, everyMs: 60000 });
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (!live)
            return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 30000);
        return () => clearInterval(timer);
    }, [live]);
    const data = status.data;
    const accounts = data?.operatorView ? accountViews(data.devices, data.sightings, data.alerts, now) : [];
    const { shown, hidden } = cardSplit(accounts);
    return <section className="chat-status-section" aria-label="Subscription status">
    <header><h2>Subscriptions</h2><a href="#operations?section=subscriptions">Details</a></header>
    {!!status.error && <p role="alert">{unavailable(status.error, "Subscriptions")}</p>}
    {status.loading && <div><p>Loading subscriptions…</p><SkeletonList shape="line" count={3} label="Loading subscriptions"/></div>}
    {data && !data.operatorView && <p className="muted">Sign in to see account names.</p>}
    {data?.operatorView && !accounts.length && <p className="muted">No subscription readings.</p>}
    {data?.operatorView && accounts.length > 0 && !shown.length && <p className="muted">No subscription in use.</p>}
    <div className="simple-sub-cards">{shown.map(account => <SimpleSubscriptionCard key={account.key} account={account} now={now}/>)}</div>
    <HiddenAccounts hidden={hidden} now={now}/>
  </section>;
}
export const SHORTCUTS_API = "/api/v1/ledger/shortcuts";
export type Shortcut = {
    id: number;
    url: string;
    title: string;
    created_at: string;
    pinned_to_top_at?: string | null;
    preview?: {
        url: string;
        revision: string;
        captured_at: string;
    } | null;
    pinned_by: {
        kind: "owner" | "agent";
        handle: string;
        name: string;
        machine: string | null;
    };
};
type ShortcutListing = {
    shortcuts: Shortcut[];
    csrf_token?: string | null;
    limits?: {
        active: number;
    };
};
const shortcutHost = (url: string) => {
    if (url.startsWith("#"))
        return "Earmark";
    try {
        return new URL(url).host;
    }
    catch {
        return "";
    }
};
function ShortcutsSummary({ live }: {
    live: boolean;
}) {
    const [changed, setChanged] = useState(0);
    const list = useSummaryRead(async (signal) => {
        const data = await ownerRequest<ShortcutListing>("", "GET", undefined, undefined, SHORTCUTS_API, signal);
        if (!Array.isArray(data?.shortcuts))
            throw new SettingsError(502, {});
        return data;
    }, live, null, changed);
    const [url, setUrl] = useState(""), [title, setTitle] = useState("");
    const [busy, setBusy] = useState(false), [error, setError] = useState("");
    const [adding, setAdding] = useState(false);
    const field = useRef<HTMLInputElement>(null), opener = useRef<HTMLButtonElement>(null);
    useEffect(() => { if (adding)
        field.current?.focus(); }, [adding]);
    const closeForm = (refocus = true) => { setAdding(false); setError(""); if (refocus)
        opener.current?.focus(); };
    const [now, setNow] = useState(Date.now);
    useEffect(() => { setNow(Date.now()); }, [list.data]);
    const csrf = list.data?.csrf_token ?? null;
    const write = async (path: string, body: unknown, failed: string) => {
        if (busy || !csrf)
            return false;
        setBusy(true);
        setError("");
        try {
            await ownerRequest(path, "POST", body, csrf, SHORTCUTS_API);
            setChanged(n => n + 1);
            return true;
        }
        catch (e) {
            setError(e instanceof SettingsError && typeof e.detail.error === "string" ? e.message : failed);
            return false;
        }
        finally {
            setBusy(false);
        }
    };
    const pin = async (event: FormEvent) => {
        event.preventDefault();
        if (!url.trim())
            return;
        if (await write("", { url: url.trim(), ...(title.trim() ? { title: title.trim() } : {}) }, "Not pinned. Try again.")) {
            setUrl("");
            setTitle("");
            closeForm();
        }
    };
    const shortcuts = list.data?.shortcuts ?? [];
    return <section className="chat-status-section" aria-label="Shortcuts">
    <header><h2>Shortcuts</h2><span className="chat-shortcut-tools">
      {list.data?.limits && <span className="muted">{shortcuts.length} of {list.data.limits.active}</span>}
      {csrf && <button type="button" ref={opener} className="icon-btn chat-shortcut-add" aria-label="Pin a link" title="Pin a link" aria-expanded={adding} aria-controls="chat-shortcut-form" onClick={() => adding ? closeForm(false) : (setError(""), setAdding(true))}><Icon name="plus" size={15}/></button>}
    </span></header>
    {csrf && adding && <form id="chat-shortcut-form" className="chat-shortcut-form" onSubmit={e => void pin(e)} aria-label="Pin a link" onKeyDown={e => { if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeForm();
        } }}>
      <input ref={field} type="text" inputMode="url" autoComplete="off" spellCheck={false} aria-label="Link to pin" placeholder="https://… or #wiki?path=…" value={url} maxLength={2000} onChange={e => setUrl(e.target.value)}/>
      <div className="chat-shortcut-form-row">
        <input type="text" autoComplete="off" aria-label="Title (optional)" placeholder="Title (optional)" value={title} maxLength={80} onChange={e => setTitle(e.target.value)}/>
        <button type="submit" className="btn secondary small" disabled={busy || !url.trim()}>Pin</button>
      </div>
    </form>}
    {error && <p role="alert" className="chat-status-warning">{error}</p>}
    {!!list.error && <p role="alert">{unavailable(list.error, "Shortcuts")}</p>}
    {list.loading && <div><p>Loading shortcuts…</p><SkeletonList shape="line" count={3} label="Loading shortcuts"/></div>}
    {list.data && !shortcuts.length && <p className="muted">No shortcuts yet. Click + to pin a link you open often; agents can pin links for you too.</p>}
    <ul className="chat-shortcuts">{shortcuts.map(s => {
            const route = s.url.startsWith("#"), top = !!s.pinned_to_top_at;
            return <li className={`chat-shortcut${top ? " pinned" : ""}`} key={s.id}>
        <ShortcutTileView id={s.id} url={s.url} title={s.title} preview={s.preview}/>
        <div className="chat-shortcut-main">
          <a className="chat-status-title" href={s.url} {...(route ? {} : { target: "_blank", rel: "noopener noreferrer" })} title={s.url}>{s.title}</a>
          <span className="chat-shortcut-meta muted">
            <span className="chat-shortcut-host">{shortcutHost(s.url)}</span>
            <span>{s.pinned_by.kind === "owner" ? "you" : s.pinned_by.name}</span>
            <time dateTime={s.created_at} title={new Date(s.created_at).toLocaleString()}>{ago(s.created_at, now)}</time>
          </span>
        </div>
        <OpenInPanel href={s.url} label={s.title}/>
        {csrf && <button type="button" className={`icon-btn chat-shortcut-top${top ? " on" : ""}`} aria-pressed={top} disabled={busy} aria-label={top ? `Unpin ${s.title}` : `Pin ${s.title} to top`} title={top ? "Unpin" : "Pin to top"} onClick={() => void write(`/${s.id}/top`, { pinned: !top }, top ? "Not unpinned. Try again." : "Not pinned. Try again.")}><Icon name="pin" size={13}/></button>}
        {csrf && <button type="button" className="icon-btn chat-shortcut-unpin" aria-label={`Remove ${s.title}`} title="Remove" disabled={busy} onClick={() => void write(`/${s.id}/unpin`, {}, "Not removed. Try again.")}><Icon name="x" size={13}/></button>}
      </li>;
        })}</ul>
  </section>;
}
function GoToMessage({ item, onGo, label }: {
    item: GalleryItem;
    onGo?: () => void;
    label?: boolean;
}) {
    const href = item.goto;
    if (!href)
        return null;
    return label ? <a className="chat-gallery-goto-link" href={href} onClick={onGo}>Go to message</a>
        : <a className="chat-gallery-goto" href={href} onClick={onGo} aria-label={`Go to message: ${item.name}`} title="Go to message"><Icon name="chat" size={12}/></a>;
}
function GalleryVideo({ item, onGo }: {
    item: GalleryItem;
    onGo?: () => void;
}) {
    const [open, setOpen] = useState(false);
    return <>
    <button type="button" className="chat-gallery-thumb chat-gallery-video" aria-label={`Play ${item.name}`} title={item.name} onClick={() => setOpen(true)}>
      <video src={item.url} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true"/>
      <span className="chat-gallery-play" aria-hidden="true">▶</span>
    </button>
    {open && <Modal title={item.name} onClose={() => setOpen(false)}><video className="image-link-full" src={item.url} controls autoPlay playsInline/>
      <div className="image-link-actions"><GoToMessage item={item} label onGo={() => { setOpen(false); onGo?.(); }}/></div></Modal>}
  </>;
}
function GallerySummary({ live, agent, onNavigate }: {
    live: boolean;
    agent: {
        handle: string;
        name: string;
    } | null;
    onNavigate?: () => void;
}) {
    const handle = agent?.handle ?? null, resident = !!handle && handle === residentHandle();
    const revision = useLedgerRevision(), [tick, setTick] = useState(0), last = useRef(0);
    useEffect(() => {
        if (!live || revision == null)
            return;
        const wait = Math.max(0, last.current + 15000 - Date.now());
        const timer = setTimeout(() => { last.current = Date.now(); setTick(n => n + 1); }, wait);
        return () => clearTimeout(timer);
    }, [live, revision]);
    const read = useSummaryRead(async (signal) => {
        if (!handle)
            return { handle, items: [] as GalleryItem[] };
        const [sent, mail, assistant] = await Promise.all([
            api.agentFiles(handle, signal),
            api.ledgerMessages({ peer: handle, participant: "human", view: "conversation" }),
            resident ? api.residentChat(signal).catch(() => null as ResidentChat | null) : Promise.resolve(null)
        ]);
        return { handle, items: galleryItems({ handle, notices: sent.notifications, mail, resident: assistant }) };
    }, live && !!handle, handle, tick);
    if (!agent)
        return <section className="chat-status-section" aria-label="Gallery">
    <header><h2>Gallery</h2></header>
    <p className="muted">Open a chat to see the images and files you and that agent have sent each other.</p>
  </section>;
    const data = read.data?.handle === handle ? read.data : null;
    const items = data?.items ?? [];
    const media = items.filter(i => i.kind !== "file"), files = items.filter(i => i.kind === "file");
    const stamp = (i: GalleryItem) => i.at ? <time dateTime={i.at} title={new Date(i.at).toLocaleString()}>{displayTime(i.at, Date.now())}</time> : null;
    return <section className="chat-status-section chat-gallery" aria-label="Gallery">
    <header><h2>Gallery</h2><span className="muted chat-gallery-who">{agent.name}</span></header>
    {!!read.error && <p role="alert">{unavailable(read.error, "Gallery")}</p>}
    {!data && !read.error && <div><p>Loading files…</p><SkeletonList shape="line" count={2} label="Loading files"/></div>}
    {data && !items.length && <p className="muted">No images or files with {agent.name} yet.</p>}
    {media.length > 0 && <div className="chat-gallery-block">
      <h3>Images{media.some(i => i.kind === "video") ? " and videos" : ""} <span className="muted">{media.length}</span></h3>
      <ul className="chat-gallery-grid">{media.map(i => <li key={i.key} className={i.from === "you" ? "from-you" : undefined}>
        {i.kind === "video" ? <GalleryVideo item={i} onGo={onNavigate}/> : <ImageLink className="chat-gallery-thumb" src={i.url} name={i.name} actions={close => <GoToMessage item={i} label onGo={() => { close(); onNavigate?.(); }}/>}/>}
        {i.from === "you" && <span className="chat-gallery-you">You</span>}
        <GoToMessage item={i} onGo={onNavigate}/>
      </li>)}</ul>
    </div>}
    {files.length > 0 && <div className="chat-gallery-block">
      <h3>Files <span className="muted">{files.length}</span></h3>
      <ul className="chat-gallery-files">{files.map(i => <li key={i.key}>
        <Icon name="doc" size={14}/>
        <span className="chat-gallery-file-main">
          <DocumentLink href={i.url} name={i.name}>{i.name}</DocumentLink>
          <span className="chat-gallery-file-meta muted">{i.from === "you" ? "You" : agent.name}{i.size != null && <span>{fileSize(i.size)}</span>}{stamp(i)}<GoToMessage item={i} label onGo={onNavigate}/></span>
        </span>
      </li>)}</ul>
    </div>}
  </section>;
}
export const NEW_NOTE_HREF = "#wiki?new=note";
type NotesFilter = "all" | "you" | "agent";
const COMPOSE_KEY = "earmark.notes.compose";
const draftStore = (key: string) => ({
    read: (): {
        title: string;
        body: string;
        base?: string | null;
    } | null => {
        try {
            const v = JSON.parse(sessionStorage.getItem(key) || "null");
            return v && typeof v.title === "string" && typeof v.body === "string" ? v : null;
        }
        catch {
            return null;
        }
    },
    write: (v: {
        title: string;
        body: string;
        base?: string | null;
    } | null) => { try {
        if (v)
            sessionStorage.setItem(key, JSON.stringify(v));
        else
            sessionStorage.removeItem(key);
    }
    catch { } },
});
const readCompose = () => draftStore(COMPOSE_KEY).read();
const editKey = (path: string) => `earmark.notes.edit:${path}`;
const OPEN_KEY = "earmark.notes.open";
const readOpen = (): NoteRow | null => { try {
    const v = JSON.parse(sessionStorage.getItem(OPEN_KEY) || "null");
    return v && typeof v.path === "string" && typeof v.title === "string" ? v : null;
}
catch {
    return null;
} };
const writeOpen = (row: NoteRow | null) => { try {
    if (row)
        sessionStorage.setItem(OPEN_KEY, JSON.stringify(row));
    else
        sessionStorage.removeItem(OPEN_KEY);
}
catch { } };
const KnowledgeMarkdown = lazy(() => import("./KnowledgeMarkdown"));
function NoteEditor({ page, autoformatFirst, onSaved, onClose, onNavigate }: {
    page?: {
        path: string;
        version: string;
        body: string;
        title: string;
    };
    autoformatFirst?: boolean;
    onSaved: (page: KnowledgePage, merged: boolean) => void;
    onClose: () => void;
    onNavigate?: () => void;
}) {
    const store = draftStore(page ? editKey(page.path) : COMPOSE_KEY);
    const [draft, setDraft] = useState(() => {
        const kept = store.read();
        if (page && kept && kept.base !== page.version)
            return { title: "", body: kept.body, base: kept.base ?? page.version };
        return kept ?? { title: "", body: page?.body ?? "", base: page?.version ?? null };
    });
    const [busy, setBusy] = useState<"" | "save" | "format" | "copy">(""), [error, setError] = useState(""), [note, setNote] = useState(""), [undo, setUndo] = useState<string | null>(null);
    const [conflict, setConflict] = useState(false);
    const [canFormat, setCanFormat] = useState(false);
    const text = useRef<HTMLTextAreaElement>(null), titleField = useRef<HTMLInputElement>(null);
    useEffect(() => { let on = true; void autoformatAvailable().then((ok) => { if (on)
        setCanFormat(ok); }); return () => { on = false; }; }, []);
    useEffect(() => { (page || draft.title || draft.body ? text : titleField).current?.focus(); }, []);
    useEffect(() => { store.write(page ? (draft.body !== page.body || draft.base !== page.version ? draft : null) : draft.title || draft.body ? draft : null); }, [draft]);
    useEffect(() => { const el = text.current; if (!el)
        return; el.style.height = "auto"; el.style.height = `${Math.min(el.scrollHeight + 2, Math.max(160, window.innerHeight * 0.5))}px`; }, [draft.body]);
    const empty = !draft.title.trim() && !draft.body.trim();
    const save = async () => {
        if (busy || empty || conflict)
            return;
        setBusy("save");
        setError("");
        try {
            if (page) {
                const saved = await api.saveKnowledge({ path: page.path, body: draft.body, base_version: draft.base ?? page.version, summary: "Edited in the sidebar" });
                store.write(null);
                onSaved(saved, (saved as {
                    merged?: boolean;
                }).merged === true);
            }
            else {
                const saved = await saveNewNote(draft.title, draft.body);
                store.write(null);
                onSaved(saved as KnowledgePage, false);
            }
        }
        catch (e) {
            if (page && e instanceof ApiError && e.status === 409) {
                setConflict(true);
                setError("This note changed elsewhere since you opened it, and the changes overlap. Nothing was saved; your text is still here.");
            }
            else
                setError((e as Error).message || "Not saved. Your note is still here.");
        }
        finally {
            setBusy("");
        }
    };
    const running = useRef<AbortController | null>(null);
    useEffect(() => () => running.current?.abort(), []);
    const format = async () => {
        if (busy || !draft.body.trim())
            return;
        const before = draft.body, abort = new AbortController();
        running.current = abort;
        setBusy("format");
        setError("");
        setNote("");
        setUndo(null);
        try {
            const r = await autoformatText(before, abort.signal);
            setNote(r.note);
            if (r.body !== null) {
                const next = r.body;
                setDraft((d) => d.body === before ? { ...d, body: next } : d);
                setUndo(before);
            }
        }
        catch (e) {
            if (!(e instanceof AutoformatCancelled))
                setError((e as Error).message);
        }
        finally {
            if (running.current === abort) {
                running.current = null;
                setBusy("");
            }
        }
    };
    useEffect(() => { if (autoformatFirst)
        void format(); }, []);
    const cancel = () => {
        if (busy === "format") {
            running.current?.abort();
            running.current = null;
            setBusy("");
            setNote("");
            return;
        }
        store.write(null);
        onClose();
    };
    const full = () => {
        if (page) {
            handOffEdit(page.path, draft.body, draft.base ?? page.version);
            store.write(null);
            onNavigate?.();
            window.location.hash = `${knowledgeHref(page.path)}&edit=1`;
            return;
        }
        handOffNote(draft.title, draft.body);
        store.write(null);
        onNavigate?.();
        window.location.hash = NEW_NOTE_HREF;
    };
    const copyAndReload = async () => {
        setBusy("copy");
        const copied = await copyText(draft.body);
        if (!text.current)
            return;
        setBusy("");
        if (!copied) {
            setError("Couldn’t copy your text. Try again or copy it manually.");
            return;
        }
        if (text.current.value !== draft.body) {
            setError("Your text changed while copying. Copy again to include your edits.");
            return;
        }
        store.write(null);
        onClose();
    };
    return <form className="chat-note-compose" aria-label={page ? "Edit note" : "New note"} onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => { if (e.key === "Escape" && busy !== "save") {
        e.preventDefault();
        e.stopPropagation();
        cancel();
    } }}>
    {!page && <input ref={titleField} type="text" aria-label="Note title (optional)" placeholder="Title (optional)" value={draft.title} readOnly={busy === "format"} maxLength={120} autoComplete="off" onChange={(e) => setDraft({ ...draft, title: e.target.value })}/>}
    <textarea ref={text} aria-label="Note" placeholder="Write your note…" value={draft.body} readOnly={busy === "format"} rows={5} onChange={(e) => { setDraft({ ...draft, body: e.target.value }); if (note) {
        setNote("");
        setUndo(null);
    } }} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void save();
    } }} aria-busy={busy === "format"}/>
    {(note || error) && <p className={`chat-note-compose-status${error ? " error" : ""}`} role={error ? "alert" : "status"}><span>{error || note}</span>
      {undo !== null && !error && <button type="button" className="linkish small" onClick={() => { setDraft((d) => ({ ...d, body: undo })); setUndo(null); setNote(""); }}>Undo</button>}</p>}
    {conflict && <div className="chat-note-conflict">
      <button type="button" className="btn small" onClick={full}>Open in full editor</button>
      <button type="button" className="btn secondary small" disabled={!!busy} onClick={() => void copyAndReload()} title="Copies your text, then shows the latest version">Copy my text and reload</button>
    </div>}
    {!conflict && <div className="chat-note-compose-actions">
      <button type="submit" className="btn small" disabled={!!busy || empty}>{busy === "save" ? "Saving…" : "Save"}</button>
      {canFormat && <button type="button" className="btn secondary small chat-note-format" disabled={!!busy || !draft.body.trim()} aria-busy={busy === "format"} onClick={() => void format()}>
        <Icon name="wand" size={13}/> {busy === "format" ? "Formatting…" : "Autoformat"}</button>}
      <span className="chat-note-compose-more">
        <button type="button" className="linkish small" disabled={!!busy} onClick={full}>Open in full editor</button>
        <button type="button" className="linkish small" disabled={busy === "save"} onClick={cancel}>Cancel</button>
      </span>
    </div>}
  </form>;
}
function NoteView({ row, paths, onBack, onSaved, onNavigate }: {
    row: NoteRow;
    paths: string[];
    onBack: () => void;
    onSaved: (page: KnowledgePage) => void;
    onNavigate?: () => void;
}) {
    const [page, setPage] = useState<KnowledgePage | null>(() => cachedNotePage(row.path));
    const [error, setError] = useState("");
    const [mode, setMode] = useState<"view" | "edit" | "format">(() => draftStore(editKey(row.path)).read() ? "edit" : "view");
    const [status, setStatus] = useState("");
    const [canFormat, setCanFormat] = useState(false);
    const [generation, setGeneration] = useState(0);
    useEffect(() => { let on = true; void autoformatAvailable().then((ok) => { if (on)
        setCanFormat(ok); }); return () => { on = false; }; }, []);
    useEffect(() => {
        let on = true;
        setError("");
        readNotePage(row.path).then((p) => { if (on)
            setPage(p); }, (e) => { if (on)
            setError((e as Error).message || "The note could not be loaded."); });
        return () => { on = false; };
    }, [row.path, generation]);
    const title = page?.title || row.title;
    const editing = mode !== "view" && page;
    return <article className="chat-note-view" aria-label={`Note: ${title}`}>
    <div className="chat-note-view-nav">
      <button type="button" className="linkish small" onClick={onBack}>← Back to list</button>
      <a className="linkish small" href={knowledgeHref(row.path)} onClick={onNavigate}>Open in full editor</a>
    </div>
    <h3 className="chat-note-view-title">{title}</h3>
    {status && <p className="chat-note-saved" role="status">{status}</p>}
    {editing ? <NoteEditor key={`${page.path}:${page.version}`} page={{ path: page.path, version: page.version, body: page.body, title: page.title }} autoformatFirst={mode === "format"} onNavigate={onNavigate} onClose={() => { setMode("view"); setGeneration((g) => g + 1); }} onSaved={(saved, merged) => { rememberNotePage(saved); setPage(saved); setMode("view"); setStatus(merged ? "Saved, merged with an edit made elsewhere." : "Saved."); onSaved(saved); }}/>
            : <>
        {page && <div className="chat-note-view-actions">
          <button type="button" className="btn secondary small" onClick={() => { setStatus(""); setMode("edit"); }}><Icon name="doc" size={13}/> Edit</button>
          {canFormat && <button type="button" className="btn secondary small chat-note-format" onClick={() => { setStatus(""); setMode("format"); }}><Icon name="wand" size={13}/> Autoformat</button>}
        </div>}
        {error && <p role="alert">{error}</p>}
        <div className="chat-note-body">{page
                    ? <Suspense fallback={<p className="muted">{row.summary}</p>}><KnowledgeMarkdown body={page.body.replace(/^# [^\n]+\r?\n/, "")} current={page.path} paths={paths}/></Suspense>
                    : <>{row.summary && <p className="muted">{row.summary}</p>}{!error && <SkeletonList shape="line" count={4} label="Loading note"/>}</>}</div>
      </>}
  </article>;
}
function NotesSummary({ live, agent, onNavigate }: {
    live: boolean;
    agent: {
        handle: string;
        name: string;
    } | null;
    onNavigate?: () => void;
}) {
    const [filter, setFilter] = useState<NotesFilter>("all");
    const [composing, setComposing] = useState(() => readCompose() !== null);
    const [saved, setSaved] = useState<{
        path: string;
        title: string;
    } | null>(null);
    const [open, setOpenState] = useState<NoteRow | null>(readOpen);
    const setOpen = (row: NoteRow | null) => { setOpenState(row); writeOpen(row); };
    const scope = filter === "agent" && !agent ? "all" : filter;
    const key: NotesScope = scope === "agent" ? `agent:${agent!.handle}` : scope;
    const [read, setRead] = useState<{
        key: NotesScope;
        rows: NoteRow[] | null;
        live: boolean;
        error: unknown;
    }>(() => ({ key, rows: cachedNotes(key)?.rows ?? null, live: false, error: null }));
    const current = read.key === key ? read : { key, rows: cachedNotes(key)?.rows ?? null, live: false, error: null };
    const visible = usePageVisible();
    useEffect(() => {
        setRead((r) => r.key === key ? r : { key, rows: cachedNotes(key)?.rows ?? null, live: false, error: null });
        if (!live || !visible)
            return;
        let stopped = false;
        const refresh = () => readNotes(key).then((rows) => { if (!stopped)
            setRead({ key, rows, live: true, error: null }); }, (error) => { if (!stopped)
            setRead((r) => r.key === key ? { ...r, error } : r); });
        void refresh();
        const timer = setInterval(() => void refresh(), 60000);
        return () => { stopped = true; clearInterval(timer); };
    }, [key, live, visible]);
    const [now, setNow] = useState(Date.now);
    useEffect(() => { setNow(Date.now()); }, [current.rows]);
    const rows = current.rows ?? [];
    const filters: Array<[
        NotesFilter,
        string
    ]> = [["all", "All"], ["you", "You"], ...(agent ? [["agent", agent.name] as [
                NotesFilter,
                string
            ]] : [])];
    const empty = scope === "you" ? "You have not edited a wiki page lately." : scope === "agent" ? `${agent!.name} has not edited a wiki page lately.` : "No wiki pages yet.";
    if (open)
        return <section className="chat-status-section" aria-label="Notes">
    <NoteView key={open.path} row={open} paths={rows.map((r) => r.path)} onNavigate={onNavigate} onBack={() => setOpen(null)} onSaved={(page) => {
                const row: NoteRow = { ...open, title: page.title, author_name: "Owner", author_handle: "human", updated_at: page.updated_at };
                rememberSavedNote(row);
                setOpen(row);
                setRead((r) => ({ ...r, rows: [row, ...(r.rows ?? []).filter((c) => c.path !== row.path)].slice(0, 30) }));
            }}/>
  </section>;
    return <section className="chat-status-section" aria-label="Notes">
    <header><h2>Notes</h2><span className="chat-shortcut-tools">
      {current.rows && !current.live && !current.error && <span className="muted chat-notes-updating" role="status">Updating…</span>}
      {!composing && <button type="button" className="btn secondary small chat-notes-new" onClick={() => { setSaved(null); setComposing(true); }}><Icon name="plus" size={13}/> New note</button>}
    </span></header>
    {composing && <NoteEditor onNavigate={onNavigate} onClose={() => setComposing(false)} onSaved={(page) => {
                const row: NoteRow = { path: page.path, title: page.title, author_name: "Owner", author_handle: "human", updated_at: page.updated_at, summary: "", owner_name: null, owner_handle: null };
                rememberSavedNote(row);
                setRead((r) => ({ ...r, rows: [row, ...(r.rows ?? []).filter((c) => c.path !== row.path)].slice(0, 30) }));
                setComposing(false);
                setSaved({ path: page.path, title: page.title });
            }}/>}
    {saved && <p className="chat-note-saved" role="status">Saved <a href={knowledgeHref(saved.path)} onClick={onNavigate}>{saved.title}</a></p>}
    <div className="chat-notes-filter" role="group" aria-label="Edited by">{filters.map(([id, label]) => <button type="button" key={id} aria-pressed={scope === id} onClick={() => setFilter(id)}>{label}</button>)}</div>
    {!!current.error && <p role="alert">{current.rows ? "Notes could not be refreshed; showing the last list." : unavailable(current.error, "Notes")}</p>}
    {!current.rows && !current.error && <div><p>Loading notes…</p><SkeletonList shape="line" count={4} label="Loading notes"/></div>}
    {current.rows && !rows.length && <p className="muted">{empty}</p>}
    <ul className="chat-notes">{rows.map(c => <li className="chat-notes-row" key={c.path}>
        <AgentAvatar name={c.author_handle === "human" ? "You" : c.author_name}/>
        <div className="chat-shortcut-main">
          <a className="chat-status-title" href={knowledgeHref(c.path)} title={c.path} onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
                    return;
                e.preventDefault();
                setSaved(null);
                setComposing(false);
                setOpen(c);
                void readNotePage(c.path).catch(() => { });
            }}>{c.title}</a>
          {c.summary && <span className="chat-note-excerpt muted">{c.summary}</span>}
          <span className="chat-shortcut-meta muted">
            <span>{c.author_handle === "human" ? "You" : c.author_name}</span>
            <time dateTime={c.updated_at} title={new Date(c.updated_at).toLocaleString()}>{ago(c.updated_at, now)}</time>
            <span className="chat-shortcut-host">{c.owner_name || (c.owner_handle ? c.owner_handle : "Shared")}</span>
          </span>
        </div>
      </li>)}</ul>
    {current.rows && <a className="chat-status-more" href="#wiki" onClick={onNavigate}>Open the wiki →</a>}
  </section>;
}
type PanelView = "for-you" | "subscriptions" | "shortcuts" | "gallery" | "notes";
const PANEL_VIEWS: Array<[
    PanelView,
    string
]> = [["for-you", "For you"], ["subscriptions", "Subscriptions"], ["shortcuts", "Shortcuts"], ["gallery", "Gallery"], ["notes", "Notes"]];
const PANEL_ICONS: Record<PanelView, IconName> = { "for-you": "inbox", subscriptions: "chart", shortcuts: "pin", gallery: "image", notes: "doc" };
export const PANEL_STORE = "earmark.chat-side-panel";
const rememberedPanel = (): PanelView => {
    try {
        const v = localStorage.getItem(PANEL_STORE);
        return PANEL_VIEWS.some(([view]) => view === v) ? v as PanelView : "for-you";
    }
    catch {
        return "for-you";
    }
};
export default function ChatStatusPanel({ live, onClose, agent = null, onNavigate }: {
    live: boolean;
    onClose: () => void;
    agent?: {
        handle: string;
        name: string;
    } | null;
    onNavigate?: () => void;
}) {
    const [panel, setPanelState] = useState<PanelView>(rememberedPanel);
    const setPanel = (view: PanelView) => {
        setPanelState(view);
        try {
            localStorage.setItem(PANEL_STORE, view);
        }
        catch { }
    };
    return <aside id="chat-status-panel" className="chat-status-panel" aria-label="Chat status">
    <div className="chat-status-heading">
      <div role="group" aria-label="Sidebar view">
        {PANEL_VIEWS.map(([view, label]) => <button type="button" key={view} className="chat-status-tab" aria-pressed={panel === view} aria-label={label} title={label} onClick={() => setPanel(view)}>
            <Icon name={PANEL_ICONS[view]} size={17}/></button>)}
      </div>
      <button type="button" className="chat-status-close" aria-label="Close sidebar" onClick={onClose}><Icon name="x" size={15}/></button>
    </div>
    <div className="chat-status-body" data-navigation-scroll>
      {panel === "for-you" ? <ForYouSummary live={live}/> : panel === "subscriptions" ? <SubscriptionSummary live={live}/>
            : panel === "shortcuts" ? <ShortcutsSummary live={live}/> : panel === "notes" ? <NotesSummary live={live} agent={agent} onNavigate={onNavigate}/>
                : <GallerySummary live={live} agent={agent} onNavigate={onNavigate}/>}
    </div>
  </aside>;
}
function ago(iso: string, now: number): string {
    const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
    if (!Number.isFinite(s))
        return "";
    if (s < 60)
        return "just now";
    if (s < 3600)
        return `${Math.floor(s / 60)} min ago`;
    if (s < 86400)
        return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
}
