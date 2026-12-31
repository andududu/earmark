import { useEffect, useState } from "react";
import Icon from "./Icon";
import { ownerRequest, SettingsError } from "../settingsApi";
import { useLedgerRevision, useUpdatesRevision } from "../live";
import { forYouHref } from "../homeRoute";
import { prefetchHandlers } from "../routeChunks";
import { forgetEarly, warmRead } from "../earlyFetch";
import "./ForYou.css";
export type ForYouPreflight = {
    evidence?: (string | number)[];
    authority?: string;
    default?: string;
    ask?: string;
    boundary?: string;
};
export type ForYouQuestion = ForYouPreflight & {
    id: number;
    asker: {
        handle: string;
        name: string;
        machine: string;
    };
    theme?: string | null;
    resurface_at?: string | null;
    question: string;
    context: string | null;
    options: string[];
    reason: string;
    urgent: boolean;
    thread_id: number | null;
    question_message_id: number;
    why_you: string | null;
    if_unanswered: string | null;
    waits_for_siteowner: boolean;
    checked_wiki: string[];
    also_asked_by: {
        handle: string;
        name: string;
        machine: string;
        at: string;
    }[];
    went_with_default: {
        at: string;
        note: string;
    } | null;
    state: "open" | "answered" | "applied" | "resolved" | "withdrawn";
    created_at: string;
    revision: number;
    answer: {
        text: string;
        option: string | null;
        origin: "owner";
        answered_at: string;
        message_id: number;
        attachments?: ForYouAttachment[];
    } | null;
    applied: {
        at: string;
        by: string;
        name?: string;
        note: string | null;
    } | null;
    closed: {
        at: string;
        by: string;
        name?: string;
        note: string | null;
    } | null;
    attachments?: ForYouAttachment[];
    details?: string | null;
    wiki_pages?: ForYouWikiPage[];
    turn?: number;
    asked_at?: string;
    ask_message_id?: number;
    thread?: ForYouTurn[];
};
export type ForYouTurn = ForYouPreflight & {
    turn: number;
    asked_at: string;
    ask_message_id: number;
    question: string;
    context: string | null;
    options: string[];
    reason: string;
    urgent: boolean;
    why_you: string | null;
    if_unanswered: string | null;
    checked_wiki: string[];
    attachments?: ForYouAttachment[];
    details?: string | null;
    wiki_pages?: ForYouWikiPage[];
    answer: {
        text: string;
        option: string | null;
        origin: "owner";
        answered_at: string;
        message_id: number;
        attachments?: ForYouAttachment[];
    } | null;
    went_with_default: {
        at: string;
        note: string;
    } | null;
    applied: {
        at: string;
        by: string;
        name?: string | null;
        note: string | null;
    } | null;
    closed: {
        at: string;
        by: string;
        name?: string | null;
        note: string | null;
    } | null;
};
export type ForYouWikiPage = {
    path: string;
    read_url: string;
};
export type ForYouAttachment = {
    agent_file_id?: number;
    sent_by?: string;
    position: number;
    name: string;
    type: string;
    size: number;
    width: number | null;
    height: number | null;
    kind: "image" | "video" | "file";
    url: string;
};
export type ForYouListing = {
    questions: ForYouQuestion[];
    open: number;
    updates_unseen?: number;
    csrf_token: string | null;
};
export type ForYouUpdate = {
    id: number;
    sender: {
        handle: string;
        name: string;
        machine: string;
    };
    title: string;
    body: string;
    category: string;
    urgent: boolean;
    source: string | null;
    source_url: string | null;
    state: "unseen" | "seen" | "archived";
    created_at: string;
    seen_at: string | null;
    archived_at: string | null;
    correction?: {
        id: number;
        count: number;
        sender: {
            handle: string;
            name: string;
        };
        title: string;
        body: string;
        source: string | null;
        source_url: string | null;
        created_at: string;
    } | null;
    fleet_faults?: string[];
    repeats?: {
        count: number;
        earlier: {
            id: number;
            title: string;
            created_at: string;
        }[];
    };
};
export type UpdatesListing = {
    updates: ForYouUpdate[];
    routine: ForYouUpdate[];
    unseen: number;
    csrf_token: string | null;
    next_offset?: number | null;
};
export const FOR_YOU_API = "/api/v1/ledger/for-you";
export const isYourCallOption = (option: string) => option.toLowerCase().replace(/[^a-z]/g, "") === "yourcall";
export const FOR_YOU_UPDATES_API = FOR_YOU_API + "/updates";
export const forYouList = (query: string) => ownerRequest<ForYouListing>(query, "GET", undefined, undefined, FOR_YOU_API);
const warmForYou = () => { for (const q of ["?state=active&limit=100", "?state=closed&limit=50"])
    warmRead(FOR_YOU_API + q, true); };
export const FOR_YOU_CHANGED = "earmark:for-you-changed";
export async function sendForYouAnswer(q: Pick<ForYouQuestion, "id" | "revision">, answer: {
    option?: string | null;
    text?: string;
    files?: {
        name: string;
        data: string;
    }[];
    input?: unknown;
    secret?: {
        title: string;
        value: string;
    };
}, csrf: string): Promise<{
    redacted?: boolean;
    saved_to_logins?: boolean;
    question?: ForYouQuestion;
}> {
    const text = answer.text?.trim() ?? "";
    const result = await ownerRequest<{
        redacted?: boolean;
        saved_to_logins?: boolean;
        question?: ForYouQuestion;
    }>(`/${q.id}/answer`, "POST", { ...(answer.option ? { option: answer.option } : {}), ...(text ? { text } : {}),
        ...(answer.files?.length ? { files: answer.files } : {}), ...(text && answer.input !== undefined ? { input: answer.input } : {}),
        ...(answer.secret ? { secret: answer.secret } : {}), expected_revision: q.revision }, csrf, FOR_YOU_API);
    forgetEarly(FOR_YOU_API);
    window.dispatchEvent(new Event(FOR_YOU_CHANGED));
    return result ?? {};
}
export async function dismissForYouQuestion(q: Pick<ForYouQuestion, "id" | "revision">, csrf: string): Promise<void> {
    await ownerRequest(`/${q.id}/dismiss`, "POST", { expected_revision: q.revision }, csrf, FOR_YOU_API);
    forgetEarly(FOR_YOU_API);
    window.dispatchEvent(new Event(FOR_YOU_CHANGED));
}
export default function ForYouButton({ active, onNavigate }: {
    active: boolean;
    onNavigate: () => void;
}) {
    const [open, setOpen] = useState<number | "missing" | "failed" | null>(null);
    const [updates, setUpdates] = useState(0);
    const [changed, setChanged] = useState(0);
    const revision = useLedgerRevision(), updatesRevision = useUpdatesRevision();
    useEffect(() => {
        const bump = () => setChanged(n => n + 1);
        window.addEventListener(FOR_YOU_CHANGED, bump);
        return () => window.removeEventListener(FOR_YOU_CHANGED, bump);
    }, []);
    useEffect(() => {
        let stopped = false;
        forYouList("?state=open&limit=1").then(r => { if (!stopped) {
            setOpen(typeof r?.open === "number" ? r.open : "failed");
            setUpdates(r?.updates_unseen ?? 0);
        } }, e => { if (!stopped)
            setOpen(e instanceof SettingsError && e.status === 404 ? "missing" : "failed"); });
        return () => { stopped = true; };
    }, [revision, updatesRevision, active, changed]);
    const count = typeof open === "number" && open > 0 ? (open > 99 ? "99+" : String(open)) : open === "failed" ? "?" : null;
    const news = updates > 0 ? (updates > 99 ? "99+" : String(updates)) : null;
    if (open === "missing")
        return null;
    return <button {...prefetchHandlers(forYouHref(), warmForYou)} className={`owner-tools-button for-you-button ${active ? "active" : ""}`} aria-label={open === "failed" ? "For you: count unavailable" : `For you${count ? `: ${count} open` : ""}${news ? `${count ? "," : ":"} ${news} new ${updates === 1 ? "update" : "updates"}` : ""}`} title={open === "failed" ? "Questions for you (couldn't load the count)" : "Questions for you"} aria-current={active ? "page" : undefined} onClick={onNavigate}>
    <Icon name="inbox"/><span className="for-you-label">For you</span>{count && <span className={`for-you-count questions ${open === "failed" ? "unknown" : ""}`} role="img" aria-label={open === "failed" ? "Question count unavailable" : `${count} ${open === 1 ? "question" : "questions"} waiting`}>{count}</span>}
    {news && <span className="for-you-count updates" role="img" aria-label={`${news} new ${updates === 1 ? "update" : "updates"}`} title="New updates">{news}</span>}
  </button>;
}
