import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Icon from "./Icon";
import AgentAvatar from "./AgentAvatar";
import KnowledgeMarkdown from "./KnowledgeMarkdown";
import LongText from "./LongText";
import { SkeletonList } from "./Skeleton";
import { ownerRequest, SettingsError } from "../settingsApi";
import { useUpdatesRevision } from "../live";
import { forYouHref } from "../homeRoute";
import { categoryLabel } from "../updateCategoryLabel";
import { FOR_YOU_CHANGED, FOR_YOU_UPDATES_API, type ForYouUpdate, type UpdatesListing } from "./ForYou";
export { categoryLabel };
const ago = (iso: string) => {
    const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
    return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const updateTitle = (u: ForYouUpdate) => u.fleet_faults?.length
    ? u.fleet_faults.length === 1 ? `Needs you: ${u.fleet_faults[0].replace(/^-\s*/, "")}` : `${u.fleet_faults.length} items need you`
    : u.correction?.title ?? u.title;
export default function UpdatesPane({ selectedId, tabs, onCount }: {
    selectedId: number | null;
    tabs: ReactNode;
    onCount?: (unseen: number) => void;
}) {
    const [listing, setListing] = useState<UpdatesListing | null>(null);
    const [error, setError] = useState("");
    const [routineOn, setRoutineOn] = useState(false);
    const [busy, setBusy] = useState(false);
    const [detail, setDetail] = useState<ForYouUpdate | null>(null);
    const [detailError, setDetailError] = useState("");
    const revision = useUpdatesRevision();
    const query = `?state=${routineOn ? "all" : "unseen"}&limit=100&view=lines`;
    const currentQuery = useRef(query), loadedQuery = useRef("");
    currentQuery.current = query;
    const load = useCallback(async () => {
        try {
            const r = await ownerRequest<UpdatesListing>(query, "GET", undefined, undefined, FOR_YOU_UPDATES_API);
            if (currentQuery.current !== query)
                return;
            if (!Array.isArray(r?.updates))
                throw new SettingsError(502, { error: "Updates could not be loaded." });
            loadedQuery.current = query;
            setListing(r);
            setError("");
            onCount?.(r.unseen);
        }
        catch (e) {
            if (currentQuery.current === query)
                setError(e instanceof SettingsError ? e.message : "Updates could not be loaded.");
        }
    }, [onCount, query]);
    useEffect(() => { void load(); }, [load, revision]);
    const csrf = listing?.csrf_token ?? null;
    const markSeen = useCallback(async (path: string, body: object = {}) => {
        if (!csrf)
            return;
        setBusy(true);
        try {
            const r = await ownerRequest<{
                update?: ForYouUpdate;
            }>(path, "POST", body, csrf, FOR_YOU_UPDATES_API);
            if (r.update)
                setDetail(r.update);
            await load();
            window.dispatchEvent(new Event(FOR_YOU_CHANGED));
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : "Not confirmed. Refresh and try again.");
        }
        finally {
            setBusy(false);
        }
    }, [csrf, load]);
    const listed = [...(listing?.updates ?? []), ...(listing?.routine ?? [])].find(u => u.id === selectedId) ?? null;
    const selected = listed ?? (detail?.id === selectedId ? detail : null);
    useEffect(() => {
        setDetailError("");
        if (selectedId === null || listed)
            return;
        let stopped = false;
        ownerRequest<{
            update: ForYouUpdate;
        }>(`/${selectedId}`, "GET", undefined, undefined, FOR_YOU_UPDATES_API)
            .then(r => { if (!stopped)
            setDetail(r.update); }, e => { if (!stopped)
            setDetailError(e instanceof SettingsError ? e.message : "Update could not be loaded."); });
        return () => { stopped = true; };
    }, [selectedId, listed?.id, revision]);
    const loadMore = async () => {
        if (busy || listing?.next_offset == null || loadedQuery.current !== query)
            return;
        setBusy(true);
        try {
            const r = await ownerRequest<UpdatesListing>(`${query}&offset=${listing.next_offset}`, "GET", undefined, undefined, FOR_YOU_UPDATES_API);
            if (currentQuery.current !== query)
                return;
            setListing(previous => {
                if (!previous)
                    return r;
                const tagged = (items: ForYouUpdate[], routine: boolean) => items.map(u => [u.id, { u, routine }] as const);
                const rows = [...new Map([...tagged(previous.updates, false), ...tagged(previous.routine, true), ...tagged(r.updates, false), ...tagged(r.routine, true)]).values()];
                return { ...r, updates: rows.filter(r => !r.routine).map(r => r.u), routine: rows.filter(r => r.routine).map(r => r.u) };
            });
            setError("");
            onCount?.(r.unseen);
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : "More updates could not be loaded.");
        }
        finally {
            setBusy(false);
        }
    };
    useEffect(() => { if (selected?.state === "unseen")
        void markSeen(`/${selected.id}/seen`); }, [selected?.id, selected?.state, markSeen]);
    const shown = (routineOn ? [...(listing?.updates ?? []), ...(listing?.routine ?? [])] : (listing?.updates ?? []).filter(u => u.state === "unseen"))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    return <>
    <section data-navigation-scroll className="for-you-inbox for-you-updates-inbox" aria-label="Updates">
      <h1>For you</h1>
      {tabs}
      {error && <div className="for-you-error"><p role="alert" className="small">{error}</p><button className="btn secondary" onClick={() => void load()}>Try again</button></div>}
      {!listing && !error && <SkeletonList shape="row" count={4}/>}
      {listing && <>
        <div className="for-you-updates-bar">
          <label className="for-you-routine-toggle"><input type="checkbox" checked={routineOn} onChange={e => setRoutineOn(e.target.checked)}/>Show routine</label>
          {listing.unseen > 0 && csrf && <div className="for-you-seen-actions">
            <button type="button" className="btn for-you-mark-all" disabled={busy} onClick={() => void markSeen("/seen")}>Mark all seen</button>
            <button type="button" className="btn secondary for-you-mark-older" disabled={busy} onClick={() => void markSeen("/seen-older")}>Mark older than 24h seen</button>
          </div>}
        </div>
        {!shown.length && <p className="muted small for-you-updates-empty">{routineOn ? "No update history yet." : "You’re up to date."}</p>}
        <div className="for-you-group"><ul>{shown.map(u => <li key={u.id}>
          <a href={forYouHref(undefined, "updates", u.id)} className={`for-you-row ${u.id === selectedId ? "selected" : ""} ${u.state === "unseen" ? "unanswered" : ""}`} aria-current={u.id === selectedId ? "page" : undefined} aria-label={`${u.sender.name}: ${updateTitle(u)}`}>
            <AgentAvatar name={u.sender.name}/>
            <span className="for-you-row-text">
              <span className="for-you-subject" title={updateTitle(u)}>{updateTitle(u)}</span>
              <span className="for-you-update-byline"><span className="for-you-update-sender">{u.sender.name}</span><span aria-hidden="true">·</span><span className="for-you-update-category">{categoryLabel(u.category)}</span>
                {u.repeats && <span aria-label={`Reported ${u.repeats.count} times`}>×{u.repeats.count}</span>}
                {u.urgent && <span className="for-you-urgent">Urgent</span>}
                {u.correction && <span>Corrected</span>}
                {u.state === "unseen" && <span className="for-you-dot" aria-label="New"/>}<time dateTime={u.created_at}>{ago(u.created_at)}</time></span>
            </span>
          </a>
        </li>)}</ul></div>
        {listing.next_offset != null && <button type="button" className="btn secondary for-you-more" disabled={busy} onClick={() => void loadMore()}>Show more</button>}
      </>}
    </section>
    <section data-navigation-scroll className="for-you-reader" aria-label="Update">
      {selected ? <UpdateReader key={selected.id} u={selected}/>
            : <div className="for-you-empty">{selectedId !== null ? <>
          <a className="for-you-back linkish small" href={forYouHref(undefined, "updates")}><Icon name="chevron" size={12}/> Updates</a>
          {detailError ? <p role="alert" className="small for-you-error">{detailError}</p> : <SkeletonList shape="line" count={3}/>}
        </> : <><Icon name="inbox" size={28}/><p className="muted small">Pick an update.</p></>}</div>}
    </section>
  </>;
}
function UpdateReader({ u }: {
    u: ForYouUpdate;
}) {
    const fix = u.correction ?? null;
    const source = fix ?? u;
    return <article className="for-you-message" aria-label={`Update from ${u.sender.name}`}>
    <a className="for-you-back linkish small" href={forYouHref(undefined, "updates")}><Icon name="chevron" size={12}/> Updates</a>
    <header>
      <AgentAvatar name={u.sender.name}/>
      <div><b>{u.sender.name}</b><span className="muted small"> on {u.sender.machine}</span>
        <div className="muted small"><time dateTime={u.created_at}>{when(u.created_at)}</time></div></div>
      <div className="for-you-chips"><span className="chip">{categoryLabel(u.category)}</span>{u.urgent && <span className="chip for-you-urgent">Urgent</span>}
        {fix && <span className="chip">Corrected</span>}</div>
    </header>
    <h2 className="for-you-question">{fix?.title ?? u.title}</h2>
    {fix && <p className="muted small for-you-update-meta">Corrected by {fix.sender.name} · <time dateTime={fix.created_at}>{when(fix.created_at)}</time></p>}
    <LongText text={fix?.body ?? u.body} label="update" className="for-you-update-body"><KnowledgeMarkdown body={fix?.body ?? u.body} current="" paths={[]}/></LongText>
    {(source.source || source.source_url) && <p className="muted small for-you-update-meta">Source: {source.source_url ? <a href={source.source_url} target="_blank" rel="noreferrer">{source.source ?? "Link"}</a> : source.source}</p>}
    {u.repeats && <details className="for-you-update-original"><summary className="small">Earlier ({u.repeats.earlier.length})</summary>
      <ul className="muted small">{u.repeats.earlier.map(e => <li key={e.id}><a href={forYouHref(undefined, "updates", e.id)}><time dateTime={e.created_at}>{when(e.created_at)}</time> · {e.title}</a></li>)}</ul></details>}
    {fix && <details className="for-you-update-original"><summary className="small">Original</summary>
      {u.title !== fix.title && <h3>{u.title}</h3>}
      <LongText text={u.body} label="original update" className="for-you-update-body muted"><KnowledgeMarkdown body={u.body} current="" paths={[]}/></LongText></details>}
  </article>;
}
