import { scrollPageTop } from "../navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import AgentAvatar from "../components/AgentAvatar";
import Icon from "../components/Icon";
import { SkeletonList } from "../components/Skeleton";
import { warmRead } from "../earlyFetch";
import { ownerRequest, SettingsError } from "../settingsApi";
import { useLedgerRevision } from "../live";
import { forYouHref, messageHref } from "../homeRoute";
import { knowledgeHref } from "../components/knowledgeLinks";
import { forYouList, type ForYouListing, type ForYouQuestion, type ForYouPreflight, type ForYouWikiPage } from "../components/ForYou";
import ForYouReply, { Attachments, turnEntries, waitsFor, said, type Entry } from "../components/ForYouAnswer";
import ForYouUpdates from "../components/ForYouUpdates";
import LongText from "../components/LongText";
import "./for-you.css";
const REASONS: Record<string, string> = { money: "Money", accounts: "Accounts", credentials: "Credentials", irreversible: "Irreversible",
    external_disclosure: "External", preference: "Preference", blocked: "Blocked" };
const STATE: Record<ForYouQuestion["state"], string> = { open: "Waiting for you", answered: "Answered, with Resident", applied: "Done", resolved: "Finished", withdrawn: "Withdrawn by agent" };
const ago = (iso: string) => {
    const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
    return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const defaulted = (q: ForYouQuestion) => q.state === "applied" && !!q.went_with_default && !q.answer;
const stateLabel = (q: ForYouQuestion) => defaulted(q) ? "Went with default" : STATE[q.state];
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const SEEN_KEY = "earmark.forYou.seen";
type SeenKey = number | string;
const seenKey = (q: Pick<ForYouQuestion, "id" | "turn">): SeenKey => q.turn ? `${q.id}.${q.turn}` : q.id;
const readSeen = (): Set<SeenKey> => { try {
    return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]"));
}
catch {
    return new Set();
} };
const writeSeen = (seen: Set<SeenKey>) => { try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-300)));
}
catch { } };
function inboxOrder(a: ForYouQuestion, b: ForYouQuestion): number {
    const rank = (q: ForYouQuestion) => q.state === "open" ? (q.urgent ? 0 : 1) : q.state === "answered" || q.state === "applied" ? 2 : 3;
    return rank(a) - rank(b) || b.id - a.id;
}
export default function ForYouPage({ id, tab, update = null }: {
    id: number | null;
    tab?: "updates";
    update?: number | null;
}) {
    const [listing, setListing] = useState<ForYouListing | null>(null);
    const [error, setError] = useState("");
    const updatesTab = tab === "updates";
    const [seen, setSeen] = useState(readSeen);
    const revision = useLedgerRevision();
    const load = useCallback(async () => {
        try {
            const [active, closed] = await Promise.all([forYouList("?state=active&limit=100"), forYouList("?state=closed&limit=50")]);
            setListing({ ...active, questions: [...active.questions, ...closed.questions].sort(inboxOrder) });
            setError("");
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : "For you could not be loaded.");
        }
    }, []);
    useEffect(() => { void load(); }, [load, revision]);
    const selected = listing?.questions.find(q => q.id === id) ?? null;
    const selectedKey = selected ? seenKey(selected) : id;
    useEffect(() => {
        if (selectedKey === null || seen.has(selectedKey))
            return;
        const next = new Set(seen).add(selectedKey);
        setSeen(next);
        writeSeen(next);
    }, [selectedKey, seen]);
    useEffect(() => { scrollPageTop(); }, [id]);
    const warmQuestion = (q: ForYouQuestion) => warmRead(`/api/v1/ledger/messages/${q.question_message_id}`, true);
    const firstWaiting = listing?.questions.find(q => q.state === "open");
    useEffect(() => { if (id === null && firstWaiting)
        warmQuestion(firstWaiting); }, [id, firstWaiting?.id]);
    const [unseen, setUnseen] = useState<number | null>(null);
    const updatesCount = unseen ?? listing?.updates_unseen ?? 0;
    const tabs = <nav className="for-you-tabs" aria-label="For you">
    <a href={forYouHref()} className={!updatesTab ? "on" : ""} aria-current={!updatesTab ? "page" : undefined}>Questions{listing && listing.open > 0 && <span className="for-you-count questions" role="img" aria-label={`${listing.open} waiting`}>{listing.open}</span>}</a>
    <a href={forYouHref(undefined, "updates")} className={updatesTab ? "on" : ""} aria-current={updatesTab ? "page" : undefined}>Updates{updatesCount > 0 && <span className="for-you-count updates" role="img" aria-label={`${updatesCount} new`}>{updatesCount}</span>}</a>
  </nav>;
    const groups = useMemo(() => {
        const qs = listing?.questions ?? [];
        return [["Waiting for you", qs.filter(q => q.state === "open")], ["Answered", qs.filter(q => q.state === "answered" || q.state === "applied")],
            ["Done", qs.filter(q => q.state === "resolved" || q.state === "withdrawn")]] as const;
    }, [listing]);
    if (updatesTab)
        return <main data-navigation-scroll className={`for-you-surface for-you-updates-surface ${update !== null ? "has-selection" : ""}`} aria-label="For you">
    <ForYouUpdates selectedId={update} tabs={tabs} onCount={setUnseen}/>
  </main>;
    return <main data-navigation-scroll className={`for-you-surface ${id !== null ? "has-selection" : ""}`} aria-label="For you">
    <section data-navigation-scroll className="for-you-inbox" aria-label="Questions">
      <h1>For you</h1>
      {tabs}
      {error && <div className="for-you-error"><p role="alert" className="small">{error}</p><button className="btn secondary" onClick={() => void load()}>Try again</button></div>}
      {!listing && !error && <SkeletonList shape="row" count={5}/>}
      {listing && !listing.questions.length && <p className="muted small">No questions from agents yet.</p>}
      {groups.map(([title, items]) => items.length > 0 && <div key={title} className="for-you-group">
        <h2>{title}</h2>
        <ul>{items.map(q => <li key={q.id}>
          <a href={forYouHref(q.id)} onPointerEnter={() => warmQuestion(q)} onTouchStart={() => warmQuestion(q)} className={`for-you-row ${q.id === id ? "selected" : ""} ${q.state === "open" ? "unanswered" : ""}`} aria-current={q.id === id ? "page" : undefined} aria-label={`${q.asker.name}: ${q.question}`}>
            <AgentAvatar name={q.asker.name}/>
            <span className="for-you-row-text">
              <span className="for-you-row-top"><b>{q.asker.name}</b>{q.state === "open" && !seen.has(seenKey(q)) && <span className="for-you-dot" aria-label="Unread"/>}
                {q.urgent && q.state === "open" && <span className="chip for-you-urgent">Urgent</span>}<time dateTime={q.created_at}>{ago(q.created_at)}</time></span>
              <span className="for-you-subject">{q.question}</span>
              <span className="for-you-snippet">{q.state === "open" ? `${q.turn ? "Follow-up: " : ""}${q.context ?? REASONS[q.reason]}` : q.answer ? `You: ${q.answer.text}` : defaulted(q) ? `Went with: ${q.if_unanswered}` : STATE[q.state]}</span>
            </span>
          </a>
        </li>)}</ul>
      </div>)}
    </section>
    <section data-navigation-scroll className="for-you-reader" aria-label="Question">
      
      {selected ? <Reader key={`${selected.id}.${selected.turn ?? 0}`} q={selected} csrf={listing!.csrf_token} onChanged={load}/>
            : <div className="for-you-empty">{id !== null ? <>
          <a className="for-you-back linkish small" href={forYouHref()}><Icon name="chevron" size={12}/> For you</a>
          {error ? <><p role="alert" className="small for-you-error">{error}</p><button className="btn secondary" onClick={() => void load()}>Try again</button></>
                        : listing ? <p className="muted">That question is not here any more.</p> : <SkeletonList shape="line" count={3}/>}
        </> : <><Icon name="chat" size={28}/><p className="muted small">Pick a question.</p></>}</div>}
    </section>
  </main>;
}
type Reply = {
    id: number;
    from_handle: string;
    display_name: string;
    body: string;
    ts: string;
};
function Reader({ q, csrf, onChanged }: {
    q: ForYouQuestion;
    csrf: string | null;
    onChanged: () => Promise<void>;
}) {
    const [replies, setReplies] = useState<Reply[]>([]);
    const asks = new Set([q.ask_message_id, ...(q.thread ?? []).map(t => t.ask_message_id)].filter((n): n is number => typeof n === "number"));
    useEffect(() => {
        let stopped = false;
        ownerRequest<{
            replies: Reply[];
        }>(`/${q.question_message_id}`, "GET", undefined, undefined, "/api/v1/ledger/messages")
            .then(r => { if (!stopped)
            setReplies(r.replies.filter(m => m.id !== q.answer?.message_id && m.from_handle !== "human" && !asks.has(m.id))); }, () => { });
        return () => { stopped = true; };
    }, [q.question_message_id, q.answer?.message_id, q.revision]);
    const askedAt = Date.parse(q.asked_at ?? q.created_at), turns = q.thread ?? [];
    const earlier: Entry[] = [
        ...turnEntries(q),
        ...(turns.length ? replies.filter(m => Date.parse(m.ts) < askedAt).map(m => ({ at: m.ts, who: m.display_name || m.from_handle, body: m.body })) : []),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const history: Entry[] = [
        ...(turns.length ? replies.filter(m => Date.parse(m.ts) >= askedAt) : replies).map(m => ({ at: m.ts, who: m.display_name || m.from_handle, body: m.body })),
        ...(q.went_with_default ? [{ at: q.went_with_default.at, who: q.asker.name, body: said("Went with the default", q.went_with_default.note) }] : []),
        ...(q.answer ? [{ at: q.answer.answered_at, who: "You", body: q.answer.text === "(attached files)" ? "" : q.answer.text, self: true, files: q.answer.attachments }] : []),
        ...(q.applied && q.applied.at !== q.went_with_default?.at ? [{ at: q.applied.at, who: q.applied.name ?? q.applied.by, body: said("Done", q.applied.note) }] : []),
        ...(q.closed ? [{ at: q.closed.at, who: q.closed.name ?? q.closed.by, body: said(q.state === "withdrawn" ? "Withdrew the question" : "Finished", q.closed.note) }] : []),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return <article className="for-you-message" aria-label={`Question from ${q.asker.name}`}>
    <a className="for-you-back linkish small" href={forYouHref()}><Icon name="chevron" size={12}/> For you</a>
    <header>
      <AgentAvatar name={q.asker.name}/>
      <div><b>{q.asker.name}</b><span className="muted small"> on {q.asker.machine}</span>
        <div className="muted small"><time dateTime={q.created_at}>{when(q.created_at)}</time></div></div>
      <div className="for-you-chips">{q.theme && <span className="chip">{q.theme}</span>}<span className="chip">{REASONS[q.reason] ?? q.reason}</span>
        {q.urgent && q.state === "open" && <span className="chip for-you-urgent">Urgent</span>}<span className="chip">{stateLabel(q)}</span></div>
    </header>
    {earlier.length > 0 && <History items={earlier} label="Earlier in this conversation"/>}
    {turns.length > 0 && <p className="for-you-followup-label small muted">Follow-up · <time dateTime={q.asked_at}>{when(q.asked_at ?? q.created_at)}</time></p>}
    <h2 className="for-you-question">{q.question}</h2>
    {q.context && <p className="for-you-context">{q.context}</p>}
    <Preflight card={q}/>
    {q.details && <LongText text={q.details} label="details" className="for-you-details"/>}
    {!!q.attachments?.length && <Attachments items={q.attachments}/>}
    {!!q.wiki_pages?.length && <WikiPages pages={q.wiki_pages}/>}
    {(q.why_you || q.if_unanswered) && <dl className="for-you-triage">
      {q.why_you && <div><dt>Why you</dt><dd>{q.why_you}</dd></div>}
      {q.if_unanswered && <div><dt>If you don't answer</dt><dd>{q.if_unanswered}
        {q.waits_for_siteowner && <span className="for-you-waits small">Waits for you: silence is never a yes for {waitsFor(q.reason)}.</span>}</dd></div>}
    </dl>}
    {q.also_asked_by.length > 0 && <p className="for-you-meta muted small">Also asked by {q.also_asked_by.map(a => a.name).join(", ")}</p>}
    {q.checked_wiki.length > 0 && <p className="for-you-meta muted small">Read first: {q.checked_wiki.map((p, i) => <span key={p}>{i ? ", " : ""}<a href={knowledgeHref(p)}>{wikiLabel(p)}</a></span>)}</p>}
    {q.thread_id && <a className="small" href={messageHref(q.thread_id)}>Open the thread it came from</a>}
    {history.length > 0 && <History items={history} label="History"/>}
    {(q.state === "open" || defaulted(q)) && (csrf ? <ForYouReply q={q} csrf={csrf} onSent={onChanged} onConflict={() => void onChanged()}/>
            : <p className="muted small">Open Earmark at its usual address to answer.</p>)}
  </article>;
}
const wikiLabel = (path: string) => path.replace(/^Shared\//, "").replace(/\.md$/, "");
function WikiPages({ pages }: {
    pages: ForYouWikiPage[];
}) {
    return <p className="for-you-meta small">Wiki: {pages.map((p, i) => <span key={p.path}>{i ? ", " : ""}<a href={knowledgeHref(p.path)}>{wikiLabel(p.path)}</a></span>)}</p>;
}
function History({ items, label }: {
    items: Entry[];
    label: string;
}) {
    return <ol className="for-you-history" aria-label={label}>{items.map((h, i) => <li key={i} className={`${h.self ? "self" : ""} ${h.question ? "question" : ""}`}>
    <div className="small for-you-history-who">{!h.self && <AgentAvatar name={h.who}/>}<b>{h.who}</b>{h.label && <span className="chip">{h.label}</span>} <span className="muted"><time dateTime={h.at}>{when(h.at)}</time></span></div>
    {h.body && (h.question ? <p><b>{h.body}</b></p> : <p>{h.body}</p>)}{h.note && <p className="muted small">{h.note}</p>}
    {h.preflight && <Preflight card={h.preflight}/>}
    {h.details && <LongText text={h.details} label="details" className="for-you-details"/>}{!!h.files?.length && <Attachments items={h.files}/>}{!!h.wiki?.length && <WikiPages pages={h.wiki}/>}
  </li>)}</ol>;
}
function Preflight({ card }: {
    card: ForYouPreflight;
}) {
    const fields: [
        string,
        string | undefined
    ][] = [["Evidence", card.evidence?.join(", ")], ["Authority", card.authority], ["Default", card.default], ["Ask", card.ask], ["Boundary", card.boundary]];
    if (!fields.some(([, value]) => value))
        return null;
    return <dl className="for-you-triage">{fields.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd><LongText text={value} label={label.toLowerCase()}/></dd></div>)}</dl>;
}
