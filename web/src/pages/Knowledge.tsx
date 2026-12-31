import { navigateDestination, scrollPageTop, useNavigationRoot } from "../navigation";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { api, knowledgePagesUrl, type KnowledgePage, type KnowledgeRevision, type KnowledgeSummary, type KnowledgeSpace, type LedgerAgent } from "../api";
import AgentAvatar from "../components/AgentAvatar";
import Icon from "../components/Icon";
import LongText from "../components/LongText";
import Modal from "../components/Modal";
import KnowledgeMarkdown, { headingId, knowledgeHref, knowledgeSpaceHref } from "../components/KnowledgeMarkdown";
import { ActivityFeed, LatestChanges, whenText } from "../components/KnowledgeActivity";
import KnowledgeTree from "../components/KnowledgeTree";
import WikiPrint from "../components/WikiPrint";
import { exportReadiness } from "../wikiPrint";
import WikiLivePage, { LIVE_FORMAT_IDLE, type LiveFormat, type LiveFormatControls, type LiveStatus } from "../components/WikiLivePage";
import { Dropdown, type DropdownOption } from "../components/Dropdown";
import { residentHandle } from "../homeRoute";
import { copyText } from "../copy";
import { SkeletonList } from "../components/Skeleton";
import { lastKnownJson, readList as list } from "../lastKnown";
import { AutoformatCancelled, autoformatAvailable, autoformatText, NOTES_FOLDER, noteName, notePathCandidate, saveNewNote, takeHandOff } from "../wikiNotes";
const scrollLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
        scrollPageTop();
};
const address = () => new URLSearchParams(window.location.hash.split("?")[1] || "");
type Draft = {
    path: string;
    body: string;
    base_version: string | null;
    summary: string;
    title?: string;
    auto?: boolean;
};
const draftKey = (name: string) => `earmark.knowledge.draft:${name}`;
type FormatState = {
    busy: boolean;
    error: string;
    note: string;
    undo: string | null;
};
const FORMAT_IDLE: FormatState = { busy: false, error: "", note: "", undo: null };
const VIEWS = [["latest", "Latest"], ["activity", "Activity"], ["browse", "Browse"]] as const;
type View = typeof VIEWS[number][0];
const viewOf = (value: string | null): View => VIEWS.some(([id]) => id === value) ? value as View : "latest";
type SideView = "tree" | "recent";
const SIDE_KEY = "earmark.wiki.sidebar";
const readSide = (): SideView => { try {
    return localStorage.getItem(SIDE_KEY) === "recent" ? "recent" : "tree";
}
catch {
    return "tree";
} };
const seenPages = new Map<string, KnowledgePage>();
let seenDirectory: KnowledgeSummary[] | null = null;
const viewHref = (space: string, view: View) => `${knowledgeSpaceHref(space)}${view === "latest" ? "" : `&tab=${view}`}`;
export default function Knowledge() {
    const [selected, setSelected] = useState(() => address().get("path") || "");
    const [anchor, setAnchor] = useState(() => address().get("anchor") || "");
    const [space, setSpace] = useState(() => address().get("space") || "all");
    const [view, setView] = useState<View>(() => viewOf(address().get("tab")));
    const [spaces, setSpaces] = useState<KnowledgeSpace[]>([]);
    const [pages, setPages] = useState<KnowledgeSummary[]>(() => seenDirectory ?? []);
    const [pagesReady, setPagesReady] = useState(() => seenDirectory !== null);
    const [sideView, setSideView] = useState<SideView>(readSide);
    const chooseSide = (next: SideView) => { setSideView(next); try {
        localStorage.setItem(SIDE_KEY, next);
    }
    catch { } };
    const [linkedFrom, setLinkedFrom] = useState<Awaited<ReturnType<typeof api.knowledgeBacklinks>>["pages"]>([]);
    const [results, setResults] = useState<KnowledgeSummary[]>([]);
    const [people, setPeople] = useState<LedgerAgent[]>([]);
    const [query, setQuery] = useState("");
    const [section, setSection] = useState("");
    const [archive, setArchive] = useState(false);
    const [searching, setSearching] = useState(true);
    const [total, setTotal] = useState(0);
    const [more, setMore] = useState(false);
    const [page, setPage] = useState<KnowledgePage | null>(null);
    const [missing, setMissing] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [draft, setDraft] = useState<Draft | null>(null);
    const [preview, setPreview] = useState(false);
    const [busy, setBusy] = useState(false);
    const [conflict, setConflict] = useState<KnowledgePage | null>(null);
    const [history, setHistory] = useState<KnowledgeRevision[] | null>(null);
    const [historyMore, setHistoryMore] = useState(false);
    const [past, setPast] = useState<KnowledgePage | null>(null);
    const [copied, setCopied] = useState(false);
    const [saved, setSaved] = useState(false);
    const [liveSave, setLiveSave] = useState<{
        status: LiveStatus;
        text: string;
    }>({ status: "idle", text: "" });
    const liveSaveRef = useRef<LiveStatus>("idle");
    const [liveFormat, setLiveFormat] = useState<LiveFormat>(LIVE_FORMAT_IDLE);
    const liveFormatControls = useRef<LiveFormatControls | null>(null);
    const bindLiveFormat = useCallback((controls: LiveFormatControls | null) => { liveFormatControls.current = controls; }, []);
    useEffect(() => { setLiveFormat(LIVE_FORMAT_IDLE); }, [selected]);
    const [printing, setPrinting] = useState<KnowledgePage | null>(null);
    const [exporting, setExporting] = useState(false);
    const exportSeq = useRef(0);
    useEffect(() => { exportSeq.current++; setPrinting(null); setExporting(false); }, [selected]);
    const exportPdf = async () => {
        if (exporting || printing || !selected)
            return;
        const seq = ++exportSeq.current, path = selected;
        setExporting(true);
        setError("");
        try {
            const flushed = liveFormatControls.current ? await liveFormatControls.current.flush() : true;
            const ready = exportReadiness(flushed, liveSaveRef.current);
            if (!ready.ok) {
                console.info(`earmark wiki: export ${path} held: unsaved changes`);
                if (seq === exportSeq.current)
                    setError(ready.reason);
                return;
            }
            const fresh = await api.knowledgePage(path);
            if (seq !== exportSeq.current)
                return;
            console.info(`earmark wiki: export ${fresh.path} read ${fresh.version.slice(0, 8)} (${fresh.body.length} characters)`);
            setPrinting(fresh);
        }
        catch (e) {
            console.warn(`earmark wiki: export ${path} failed: ${(e as Error).message}`);
            if (seq === exportSeq.current)
                setError(`Couldn't export the page: ${(e as Error).message}`);
        }
        finally {
            if (seq === exportSeq.current)
                setExporting(false);
        }
    };
    const [noteRequest, setNoteRequest] = useState(() => address().get("new") === "note" ? 1 : 0);
    const [format, setFormat] = useState<FormatState>(FORMAT_IDLE);
    const [canFormat, setCanFormat] = useState(false);
    useEffect(() => { let on = true; void autoformatAvailable().then((ok) => { if (on)
        setCanFormat(ok); }); return () => { on = false; }; }, []);
    const formatSeq = useRef(0), formatAbort = useRef<AbortController | null>(null);
    const stopFormat = () => { formatSeq.current++; formatAbort.current?.abort(); formatAbort.current = null; setFormat(FORMAT_IDLE); };
    useNavigationRoot("#wiki", () => {
        setSelected("");
        setAnchor("");
        setSpace("all");
        setView("latest");
        setQuery("");
        setSection("");
        setArchive(false);
        setDraft(null);
        setHistory(null);
        setPast(null);
    });
    const searchSeq = useRef(0);
    const live = useRef({ spaces: false, people: false, results: false });
    const [listed, setListed] = useState(false);
    const readSeq = useRef(0);
    useEffect(() => { const changed = () => { const params = address(); if (params.get("new") === "note")
        setNoteRequest((n) => n + 1); setSelected(params.get("path") || ""); setAnchor(params.get("anchor") || ""); if (!params.get("path")) {
        setSpace(params.get("space") || "all");
        setView(viewOf(params.get("tab")));
        setQuery("");
        setSection("");
    } }; window.addEventListener("hashchange", changed); return () => window.removeEventListener("hashchange", changed); }, []);
    const directory = useCallback(async () => {
        const everyPage = async () => {
            const batch = (offset: number) => api.knowledgePages({ space: "all", archive: "1", limit: "200", offset: String(offset) });
            const first = await batch(0), all = list(first.pages, "pages");
            if (first.more && all.length) {
                const step = all.length, offsets: number[] = [];
                for (let offset = step; offset < first.total; offset += step)
                    offsets.push(offset);
                for (const result of await Promise.all(offsets.map(batch)))
                    all.push(...list(result.pages, "pages"));
            }
            seenDirectory = all;
            setPages(all);
            setPagesReady(true);
        };
        await Promise.all([everyPage(), api.knowledgeSpaces().then((next) => { setSpaces(list(next, "spaces")); live.current.spaces = true; }),
            api.ledgerAgents(false, true).then((next) => { setPeople(list(next, "agents").filter((a) => !["human", "earmark"].includes(a.handle))); live.current.people = true; })]);
    }, []);
    useEffect(() => {
        void lastKnownJson<KnowledgeSpace[]>("/api/v1/ledger/knowledge/spaces").then((hit) => { if (hit && !live.current.spaces && Array.isArray(hit.data))
            setSpaces(hit.data); });
        void lastKnownJson<LedgerAgent[]>("/api/v1/ledger/agents").then((hit) => { if (hit && !live.current.people && Array.isArray(hit.data))
            setPeople(hit.data.filter((a) => !["human", "earmark"].includes(a.handle))); });
        if (!address().get("path") && !address().get("space"))
            void lastKnownJson<{
                total: number;
                more: boolean;
                pages: KnowledgeSummary[];
            }>(knowledgePagesUrl({ space: "all", q: "", prefix: "", archive: "0", offset: "0", sort: "recent" })).then((hit) => {
                if (hit && !live.current.results && Array.isArray(hit.data?.pages)) {
                    setResults(hit.data.pages);
                    setTotal(Number(hit.data.total) || hit.data.pages.length);
                    setMore(hit.data.more === true);
                    setListed(true);
                }
            });
    }, []);
    useEffect(() => { void directory().catch((e) => setError(e.message)); }, [directory]);
    const search = useCallback(async (offset = 0) => {
        const seq = ++searchSeq.current;
        try {
            const result = await api.knowledgePages({ space, q: query, prefix: section ? `${section}/` : "", archive: archive ? "1" : "0", offset: String(offset), ...(query ? {} : { sort: "recent" }) });
            if (seq !== searchSeq.current)
                return;
            live.current.results = true;
            setListed(true);
            const pages = list(result.pages, "pages");
            setResults((old) => offset ? [...old, ...pages] : pages);
            setTotal(result.total);
            setMore(result.more);
            setSearching(false);
        }
        catch (e) {
            if (seq === searchSeq.current) {
                setError((e as Error).message);
                setSearching(false);
                setListed(true);
            }
        }
    }, [query, section, archive, space]);
    useEffect(() => { searchSeq.current++; setSearching(true); const timer = setTimeout(() => void search(), query ? 150 : 0); return () => clearTimeout(timer); }, [search]);
    useEffect(() => {
        const seq = ++readSeq.current;
        setPage(null);
        setDraft(null);
        setConflict(null);
        setMissing(false);
        setSaved(false);
        setCopied(false);
        setHistory(null);
        setPast(null);
        setError("");
        if (!anchor)
            scrollPageTop();
        if (!selected) {
            setLoading(false);
            return;
        }
        const seen = address().get("edit") === "1" ? undefined : seenPages.get(selected);
        if (seen) {
            setPage(seen);
            setSpace(seen.space);
            setLoading(false);
        }
        else
            setLoading(true);
        api.knowledgePage(selected).then((result) => {
            seenPages.set(result.path, result);
            if (seq === readSeq.current) {
                setPage(result);
                setSpace(result.space);
                setSection("");
                if (address().get("edit") === "1") {
                    try {
                        window.history.replaceState(window.history.state, "", knowledgeHref(result.path));
                    }
                    catch { }
                    editRequest.current = result;
                    setEditTick((n) => n + 1);
                }
            }
        }).catch((e) => {
            if (seq !== readSeq.current)
                return;
            if (e.status === 404) {
                seenPages.delete(selected);
                setPage(null);
                setMissing(true);
                const match = /^Agents\/([^/]+?)(?:\.md$|\/)/.exec(selected);
                if (match)
                    setSpace(`agent:${match[1]}`);
            }
            else
                setError(e.message);
        }).finally(() => { if (seq === readSeq.current)
            setLoading(false); });
    }, [selected]);
    useEffect(() => {
        if (!noteRequest)
            return;
        try {
            window.history.replaceState(window.history.state, "", "#wiki");
        }
        catch { }
        stopFormat();
        setConflict(null);
        const handed = takeHandOff();
        setDraft({ path: NOTES_FOLDER, title: handed?.title ?? "", body: handed?.body ?? "", base_version: null, summary: "", auto: true });
        setPreview(false);
        setSaved(false);
        setError("");
        focusBody.current = true;
    }, [noteRequest]);
    const focusBody = useRef(false), bodyField = useRef<HTMLTextAreaElement>(null);
    useEffect(() => { if (draft && focusBody.current && bodyField.current) {
        focusBody.current = false;
        bodyField.current.focus();
    } }, [draft]);
    const editRequest = useRef<KnowledgePage | null>(null), [editTick, setEditTick] = useState(0);
    useEffect(() => { const p = editRequest.current; if (!p)
        return; editRequest.current = null; edit(p.body, p.version, true); }, [editTick]);
    useEffect(() => {
        setLinkedFrom([]);
        if (!page)
            return;
        let current = true;
        api.knowledgeBacklinks(page.path).then((r) => { if (current && Array.isArray(r.pages))
            setLinkedFrom(r.pages); }).catch(() => { });
        return () => { current = false; };
    }, [page?.path, page?.version]);
    useEffect(() => {
        if (!page)
            return;
        if (anchor)
            requestAnimationFrame(() => document.getElementById(anchor)?.scrollIntoView({ block: "start" }));
    }, [page, selected, anchor]);
    useEffect(() => {
        if (!draft)
            return;
        try {
            sessionStorage.setItem(draftKey(draft.path), JSON.stringify(draft));
        }
        catch { }
        const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [draft]);
    const edit = (body = page?.body || "", base = page?.version || null, recover = true) => {
        let next: Draft = { path: selected, body, base_version: base, summary: "" };
        if (recover)
            try {
                const old = JSON.parse(sessionStorage.getItem(draftKey(selected)) || "null");
                if (old?.path === selected && typeof old.body === "string" && (old.base_version === null || /^[a-f0-9]{40}$/.test(old.base_version)))
                    next = old;
            }
            catch { }
        setDraft(next);
        setPreview(false);
        setSaved(false);
        setError("");
        stopFormat();
    };
    const startNew = () => { stopFormat(); setConflict(null); setDraft({ path: space.startsWith("agent:") ? `Agents/${space.slice(6)}/` : "Shared/", body: "", base_version: null, summary: "" }); setPreview(false); setSaved(false); setError(""); };
    const discard = () => { if (draft)
        sessionStorage.removeItem(draftKey(draft.path)); stopFormat(); setDraft(null); setConflict(null); setError(""); };
    const autoformat = async () => {
        if (!draft || format.busy || !draft.body.trim())
            return;
        const seq = ++formatSeq.current, before = draft.body, abort = new AbortController();
        formatAbort.current = abort;
        setFormat({ busy: true, error: "", note: "", undo: null });
        try {
            const result = await autoformatText(before, abort.signal);
            if (seq !== formatSeq.current)
                return;
            if (result.body === null) {
                setFormat({ ...FORMAT_IDLE, note: result.note });
                return;
            }
            const next = result.body;
            setDraft((d) => d && d.body === before ? { ...d, body: next } : d);
            setFormat({ ...FORMAT_IDLE, note: result.note, undo: before });
        }
        catch (e) {
            if (seq === formatSeq.current && !(e instanceof AutoformatCancelled))
                setFormat({ ...FORMAT_IDLE, error: (e as Error).message });
        }
        finally {
            if (formatAbort.current === abort)
                formatAbort.current = null;
        }
    };
    const undoFormat = () => { const old = format.undo; if (old === null)
        return; setDraft((d) => d && { ...d, body: old }); setFormat(FORMAT_IDLE); };
    const save = async () => {
        if (!draft || busy || format.busy)
            return;
        setBusy(true);
        setError("");
        try {
            const next = draft.auto ? await saveNewNote(draft.title ?? "", draft.body, draft.summary) : await api.saveKnowledge(draft);
            sessionStorage.removeItem(draftKey(draft.path));
            setDraft(null);
            setConflict(null);
            setSaved(true);
            seenPages.set(next.path, next);
            if (next.path === selected)
                setPage(next);
            else
                window.location.hash = knowledgeHref(next.path);
            await directory();
            await search();
        }
        catch (e) {
            setError((e as Error).message);
            if ((e as {
                status?: number;
            }).status === 409)
                try {
                    setConflict(await api.knowledgePage(draft.path));
                }
                catch { }
        }
        finally {
            setBusy(false);
        }
    };
    const liveStatus = useCallback((status: LiveStatus, text: string, problem?: string) => {
        liveSaveRef.current = status;
        setLiveSave({ status, text });
        setError(problem ?? "");
    }, []);
    const liveStored = useCallback((next: KnowledgePage) => {
        seenPages.set(next.path, next);
        setPage((old) => old && old.path === next.path ? next : old);
        void directory();
    }, []);
    const liveMarkdown = useCallback((body: string, base: string, conflicted: boolean) => {
        setDraft({ path: selected, body, base_version: base, summary: "Edited in the wiki" });
        setPreview(false);
        setSaved(false);
        if (conflicted)
            void api.knowledgePage(selected).then(setConflict).catch(() => { });
    }, [selected]);
    const showHistory = async (offset = 0) => {
        try {
            const result = await api.knowledgeHistory(selected, offset);
            setHistory((old) => offset ? [...(old || []), ...result.revisions] : result.revisions);
            setHistoryMore(result.more);
            setPast(null);
        }
        catch (e) {
            setError((e as Error).message);
        }
    };
    const paths = pages.map((p) => p.path);
    const currentSpace = spaces.find((s) => s.id === space);
    const owner = people.find((a) => a.handle === (page?.owner_handle || (space.startsWith("agent:") ? space.slice(6) : "")));
    const visiblePages = pages.filter((p) => space === "all" || p.space === space);
    const treePages = visiblePages.filter((p) => (archive || !p.relative_path.startsWith("Archive/")) && (!section || p.section === section));
    const activeAt = (handle: string | null) => { const a = people.find((p) => p.handle === handle); return a ? Math.max(...[a.last_at, a.last_seen, a.last_message_at].map((v) => Date.parse(v || "") || 0)) : 0; };
    const dayAgo = Date.now() - 86400000;
    const spaceOptions: DropdownOption[] = [{ value: "all", label: "All spaces" }, ...spaces.map((s) => ({ s, at: activeAt(s.owner_handle) }))
            .sort((a, b) => Number(b.at >= dayAgo) - Number(a.at >= dayAgo) || (a.at >= dayAgo ? b.at - a.at : 0) || a.s.name.localeCompare(b.s.name))
            .map(({ s }) => ({ value: s.id, label: s.name, hint: s.pages ? `${s.pages} ${s.pages === 1 ? "page" : "pages"}` : "empty",
            group: !s.owner_handle ? "Shared" : s.owner_handle === residentHandle() ? "Resident" : "Agents" }))];
    const title = page?.title || owner?.display_name || selected.split("/").pop()?.replace(/\.md$/, "") || "Wiki";
    return <div className="knowledge-page">
    <header className="knowledge-header"><div><h1>Wiki</h1></div><button className="btn secondary" onClick={startNew}><Icon name="plus"/> New page</button></header>
    <div className="knowledge-layout">
      <aside data-navigation-scroll className="knowledge-sidebar">
        <div className="knowledge-space-label"><span aria-hidden="true">Space</span><Dropdown ariaLabel="Knowledge space" value={space} options={spaceOptions} groupOrder={["Shared", "Resident", "Agents"]} searchable triggerClassName="dropdown-input" onChange={(next) => { window.location.hash = selected ? knowledgeSpaceHref(next) : viewHref(next, view); }}/></div>
        <input type="search" aria-label="Search knowledge" placeholder="Search…" value={query} onChange={(e) => setQuery(e.target.value)}/>
        <div className="knowledge-filters"><Dropdown ariaLabel="Knowledge section" value={section} onChange={setSection} triggerClassName="dropdown-input" options={[{ value: "", label: "All sections" }, ...[...new Set(visiblePages.map((p) => p.section))].sort().map((name) => ({ value: name, label: name }))]}/>
          <label className="small"><input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)}/> Include archive</label></div>
        <a className={`knowledge-home-link ${!selected ? "selected" : ""}`} href="#wiki" onClick={event => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                return;
            event.preventDefault();
            navigateDestination("#wiki");
        }}><Icon name="home"/> Library</a>
        {!query && <div className="knowledge-side-tabs" role="tablist" aria-label="Sidebar">{([["tree", "Pages"], ["recent", "Recent"]] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={sideView === id} className={sideView === id ? "selected" : ""} onClick={() => chooseSide(id)}>{label}</button>)}</div>}
        {!query && sideView === "tree" ? <>
          <div className="knowledge-count">{pagesReady ? `${treePages.length} ${treePages.length === 1 ? "page" : "pages"}` : <span className="skeleton skel-line" style={{ width: 64 }} aria-hidden="true"/>}</div>
          {!pagesReady ? <SkeletonList shape="line" count={12} label="Loading pages"/> : <KnowledgeTree pages={treePages} spaces={spaces} grouped={space === "all"} selected={selected}/>}
        </> : <>
          <div className="knowledge-count">{searching && listed ? "Searching…" : listed ? `${total} ${total === 1 ? "page" : "pages"}${query ? " found" : ""}` : <span className="skeleton skel-line" style={{ width: 64 }} aria-hidden="true"/>}</div>
          {!listed ? <SkeletonList shape="line" count={12} label="Loading pages"/> : <nav className="reveal" aria-label="Knowledge pages">{results.filter((p) => space === "all" || p.space === space).map((p) => <a key={p.path} className={`knowledge-page-link ${selected === p.path ? "selected" : ""}`} href={knowledgeHref(p.path)} onClick={scrollLink}><span>{p.title}</span><small>{space === "all" && `${p.owner_name || "Shared"} · `}{p.relative_path}{!query && p.updated_at && ` · ${whenText(p.updated_at)}`}</small>{query && <p>{p.excerpt}</p>}</a>)}</nav>}
          {more && !searching && <button className="linkish small" onClick={() => void search(results.length)}>Load more pages</button>}
          {listed && !searching && !results.length && <p className="muted small">{query ? "No matches." : "No pages."}</p>}
        </>}
      </aside>
      <main data-navigation-scroll className="knowledge-content">
        {error && <p className="knowledge-error" role="alert">{error}</p>}
        {(page?.owner_handle || space.startsWith("agent:")) && <div className="knowledge-ownership"><Icon name="bot" size={18}/><div><b>{page?.owner_name || currentSpace?.name || owner?.display_name || space.slice(6)}’s space</b></div></div>}
        {draft ? <form className="knowledge-editor" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="knowledge-article-head"><h2>{draft.base_version ? "Edit page" : draft.auto || draft.path.startsWith(NOTES_FOLDER) ? "New note" : "New page"}</h2><button type="button" className="linkish small" onClick={discard}>Discard</button></div>
          {draft.auto ? <div className="knowledge-note-title">
            <label>Title<input type="text" value={draft.title ?? ""} readOnly={format.busy} maxLength={120} placeholder="Optional: the first line names it otherwise" onChange={(e) => setDraft({ ...draft, title: e.target.value })}/></label>
            <button type="button" className="linkish small" disabled={format.busy} onClick={() => setDraft({ ...draft, auto: false, path: notePathCandidate(noteName(draft.title ?? "", draft.body), 1), body: draft.title?.trim() && !/^\s*#\s/.test(draft.body) ? `# ${draft.title.trim()}\n\n${draft.body}` : draft.body })}>Change location</button>
          </div>
                : <label>Page path<input type="text" className="knowledge-path-input" required disabled={draft.base_version !== null} readOnly={format.busy} value={draft.path} placeholder="Shared/Projects/My project/Notes.md" onChange={(e) => setDraft({ ...draft, path: e.target.value })}/></label>}
          <div className="knowledge-editor-tabs"><button type="button" className={!preview ? "selected" : ""} onClick={() => setPreview(false)}>Write</button><button type="button" className={preview ? "selected" : ""} onClick={() => setPreview(true)}>Preview</button><span className="muted small">Markdown</span>
            {canFormat && <button type="button" className="knowledge-autoformat" disabled={format.busy || !draft.body.trim()} aria-busy={format.busy} title="Sends this draft to OpenRouter, billed to your API account. Format as Markdown, keeping your words (fixes obvious typos). Nothing is saved until you save." onClick={() => void autoformat()}><Icon name="wand" size={14}/> {format.busy ? "Formatting…" : "Autoformat"}</button>}
            {format.busy && <button type="button" className="linkish small knowledge-format-cancel" onClick={stopFormat}>Cancel</button>}</div>
          {(format.error || format.note) && <div className={`knowledge-format-status${format.error ? " error" : ""}`} role={format.error ? "alert" : "status"}><span>{format.error || format.note}</span>{format.undo !== null && <button type="button" className="linkish small" onClick={undoFormat}>Undo</button>}</div>}
          {preview ? <KnowledgeMarkdown body={draft.body} current={draft.path} paths={paths}/> : <textarea ref={bodyField} aria-label="Page Markdown" value={draft.body} readOnly={format.busy} onChange={(e) => { setDraft({ ...draft, body: e.target.value }); if (format.note || format.error)
            setFormat(FORMAT_IDLE); }} placeholder="# Title"/>}
          {conflict && <div className="knowledge-conflict"><b>Changed since you started. Merge, then save.</b><p className="muted small">Saved version · {conflict.author}</p><LongText text={conflict.body} label="saved version" mono/><button type="button" className="btn secondary" onClick={() => { setDraft({ ...draft, base_version: conflict.version }); setConflict(null); setError(""); }}>I’ve merged it</button></div>}
          <label>Summary<input type="text" value={draft.summary} readOnly={format.busy} maxLength={180} placeholder="Optional" onChange={(e) => setDraft({ ...draft, summary: e.target.value })}/></label>
          <div className="knowledge-save"><button className="btn" disabled={busy || format.busy || (!draft.auto && !draft.path) || !!conflict}>{busy ? "Saving…" : "Save page"}</button></div>
        </form> : selected ? <>
          <div className="knowledge-article-head"><div><p className="knowledge-breadcrumb">{selected.replace(/\.md$/, "").split("/").map((part, i, parts) => { const target = `${parts.slice(0, i + 1).join("/")}.md`; return <span key={i}>{i > 0 && " / "}{i < parts.length - 1 && paths.includes(target) ? <a href={knowledgeHref(target)} onClick={scrollLink}>{part}</a> : part}</span>; })}</p><h2 id={headingId(title)}>{title}</h2></div>
            {!loading && <div className="knowledge-actions"><button className="linkish small" onClick={() => edit(page?.body || `# ${title}\n\n`)} title={page ? "Edit the page's Markdown source" : undefined}><Icon name="doc"/> {page ? "Markdown" : "Create page"}</button>{page && canFormat && !draft && <button type="button" className="linkish small knowledge-live-autoformat" disabled={liveFormat.busy} aria-busy={liveFormat.busy} title="Sends this page to OpenRouter, billed to your API account. Format the page as Markdown, keeping your words (fixes obvious typos). Saved as a version you can undo." onClick={() => liveFormatControls.current?.run()}><Icon name="wand"/> {liveFormat.busy ? "Formatting…" : "Autoformat"}</button>}{page && <button className="linkish small" onClick={() => void showHistory()}><Icon name="clock"/> History</button>}{page && !draft && <button type="button" className="linkish small knowledge-export-pdf" disabled={exporting || !!printing || liveFormat.busy} aria-busy={exporting} title="Save the page as an A4 PDF (choose Save as PDF in the print dialog). Saves what you just typed first." onClick={() => void exportPdf()}><Icon name="doc"/> {exporting ? "Preparing…" : "Export PDF"}</button>}<button className="linkish small" onClick={async () => { setCopied(await copyText(`${window.location.origin}/${knowledgeHref(selected)}`)); }}>{copied ? "Copied" : "Copy link"}</button></div>}
          </div>
          {loading && <SkeletonList shape="line" count={8} label="Loading page"/>}
          {missing && <div className="knowledge-empty"><Icon name="doc" size={30}/><h3>{owner ? `${owner.display_name || owner.handle}: no notes yet` : "Page not found"}</h3>{owner?.purpose && <p>{owner.purpose}</p>}</div>}
          {page && <><p className="knowledge-byline">Edited by {page.author} · <time dateTime={page.updated_at}>{new Date(page.updated_at).toLocaleString()}</time><span role="status" className={`knowledge-live-status ${liveSave.status}`}>{saved ? " · Saved" : liveSave.text && ` · ${liveSave.text}`}</span></p>
            {(liveFormat.busy || liveFormat.error || liveFormat.note) && <div className={`knowledge-format-status${liveFormat.error ? " error" : ""}`} role={liveFormat.error ? "alert" : "status"}>
              <span>{liveFormat.storing ? "Saving the formatted page…" : liveFormat.busy ? "Formatting… the page is locked until it finishes." : liveFormat.error || liveFormat.note}</span>
              {liveFormat.busy && !liveFormat.storing && <button type="button" className="linkish small" onClick={() => liveFormatControls.current?.cancel()}>Cancel</button>}
              {liveFormat.canUndo && <button type="button" className="linkish small" onClick={() => liveFormatControls.current?.undo()}>Undo</button>}</div>}
            <WikiLivePage key={page.path} page={page} paths={paths} onStored={liveStored} onMarkdown={liveMarkdown} onStatus={liveStatus} onFormat={setLiveFormat} bindFormat={bindLiveFormat}/>
            {linkedFrom.length > 0 && <section className="knowledge-backlinks" aria-label="Linked from"><h3>Linked from</h3><ul>{linkedFrom.map((l) => <li key={l.path}><a href={knowledgeHref(l.path)} onClick={scrollLink}>{l.title}</a><small>{l.owner_name ? `${l.owner_name} · ` : ""}{l.relative_path}</small></li>)}</ul></section>}</>}
        </> : <div className="knowledge-welcome">
          <div className="wiki-tabs" role="tablist" aria-label="Wiki view">{VIEWS.map(([id, label]) => <a key={id} role="tab" aria-selected={view === id} className={view === id ? "selected" : ""} href={viewHref(space, id)} onClick={scrollLink}>{label}</a>)}</div>
          {view === "latest" && <LatestChanges space={space}/>}
          {view === "activity" && <ActivityFeed space={space}/>}
          {view === "browse" && <>
          <h2>{space.startsWith("agent:") ? `${currentSpace?.name || space.slice(6)}’s notes` : space === "all" ? "All spaces" : "Shared"}</h2>
          {currentSpace?.home_path && <a className="knowledge-featured" href={knowledgeHref(currentSpace.home_path)}><Icon name="doc"/><span>{currentSpace.pages ? "Home" : "Start a notebook"}</span><span>→</span></a>}
          <div className="knowledge-shortcuts">{[["Projects", "Projects"], ["Operations", "Operations"], ["Machines", "Machines"]].map(([key, label]) => <button key={key} onClick={() => setSection(key)}><Icon name={key === "Machines" ? "laptop" : key === "Projects" ? "folder" : "doc"} size={20}/><b>{label}</b><span>{visiblePages.filter((p) => p.section === key).length} pages</span></button>)}</div>
          <div className="knowledge-notebooks-head"><h3>Agent spaces</h3></div>
          <div className="knowledge-notebooks">{spaces.filter((s) => s.owner_handle).map((s) => { const a = people.find((a) => a.handle === s.owner_handle); return <a key={s.id} href={knowledgeSpaceHref(s.id)}><AgentAvatar name={s.name}/><div><b>{s.name}</b>{(a?.purpose || a?.bio) && <p>{a?.purpose || a?.bio}</p>}<small>{s.pages ? `${s.pages} pages` : "Empty"}</small></div></a>; })}</div>
          </>}
        </div>}
      </main>
    </div>
    {printing && <WikiPrint page={printing} paths={paths} onDone={() => setPrinting(null)}/>}
    {history && <Modal title={`History · ${title}`} onClose={() => { setHistory(null); setPast(null); }}>
      {past ? <><button className="linkish small" onClick={() => setPast(null)}>← All revisions</button><p className="knowledge-byline">{past.author} · {new Date(past.updated_at).toLocaleString()}</p><KnowledgeMarkdown body={past.body} current={past.path} paths={paths}/><button className="btn secondary" onClick={() => { edit(past.body, page!.version, false); setDraft({ path: selected, body: past.body, base_version: page!.version, summary: `Restore revision ${past.revision.slice(0, 8)}` }); setHistory(null); setPast(null); }}>Restore</button></> : <><div className="knowledge-history">{history.map((r) => <button key={r.revision} onClick={async () => { try {
            setPast(await api.knowledgePage(selected, r.revision));
        }
        catch (e) {
            setError((e as Error).message);
        } }}><b>{r.summary}</b><span>{r.author} · {new Date(r.updated_at).toLocaleString()}</span><code>{r.revision.slice(0, 8)}</code></button>)}</div>{historyMore && <button className="linkish" onClick={() => void showHistory(history.length)}>Older revisions</button>}</>}
    </Modal>}
  </div>;
}
