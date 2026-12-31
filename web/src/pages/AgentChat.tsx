import AgentRemoval from "../components/AgentRemoval";
import { codexHelperEntry } from "../../../src/codex-agent-message";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { mentionsFiles, withAgentFiles } from "../agentFiles";
import { isForYouRelay } from "../forYouRelay";
import { api, ApiError, type LedgerAgent, type LedgerMessage, type OwnerWake, type ResidentChat } from "../api";
import { awaitingRows, wakeLines, wakeOpen, wakesByMessage } from "../wakeDelivery";
import { useLedgerRevision } from "../live";
import AgentPresence, { isAgentRunning } from "../components/AgentPresence";
import AgentAvatar from "../components/AgentAvatar";
import { chatHref, chatMessageTarget, messageHref, residentHandle, subscribeResidentHandle } from "../homeRoute";
import { CALLS_ENABLED } from "../features";
import { callRoute } from "../callPresence";
import { foldIntoRuns, foldedAfterReply, foldedNearReplies, groupToolRuns, mailOpening } from "../chatGroups";
import AgentChatMessage, { ToolRun, continues, runStatus, type ChatFile, type ChatRow } from "../components/AgentChatMessage";
import AgentChatComposer, { type ComposerFile } from "../components/AgentChatComposer";
import { parseReply, replyBody, replyQuote, withReply, type ChatReply } from "../../../src/chat-reply";
import { MESSAGE_MAX } from "../messageLimit";
import { attachedSummary, attachmentName, generatedText, loadPasted, looksLikeMarkdown, pasteGoesToFile, restoredWords, savePasted, textAttachment, textFileProblem } from "../pasteAttach";
import usePageVisible from "../components/usePageVisible";
import { resendable, sendUntilAnswered } from "../sendRetry";
import Icon from "../components/Icon";
import AgentInfo from "../components/AgentInfo";
import { agentAbout } from "../components/AgentHoverCard";
import useModelSwitch from "../components/SwitchModel";
import NudgeButton, { canNudge } from "../components/NudgeButton";
import usePhoneWidth from "../components/usePhoneWidth";
import { useDictation } from "../useDictation";
import { InputTracker } from "../inputProvenance";
import { SkeletonList } from "../components/Skeleton";
import { harnessName, headerModelLabel } from "../agentModel";
import AgentAccount, { AgentAccountSkeleton } from "../components/AgentAccount";
import { agentAccount, agentAccountKey, lastKnownAgentAccount, rememberAgentAccount } from "../agentAccount";
import { useLiveRead } from "../liveRead";
import { subscriptionApi } from "../subscriptionApi";
import type { ChatEntry, ChatPage } from "../../../src/agent-chat";
import { hasChatText } from "../../../src/chat-text";
import { preloaded, remember } from "../chatPreload";
import { chatReplyTo } from "../replyDefault";
const OFFLINE_WARN_MS = 2500;
import "./agent-chat.css";
const DRAFT_DEBOUNCE = 400;
const MAIL_FALLBACK = 10000;
const RESENDING = "The hub didn't answer. Trying again…";
const ASSISTANT_POLL = 3000;
export const isWakeLine = (row: {
    platform?: string | null;
}) => !!row.platform && /^Earmark nudged (this agent|Resident) \(/.test(row.platform);
export function workingAfterWake(rows: ChatEntry[], agent: {
    running?: boolean;
    runtime_state?: string | null;
}): {
    opening?: string;
} | null {
    if (!agent.running || agent.runtime_state !== "running")
        return null;
    let laterInput = false;
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (isWakeLine(row))
            return {};
        if (row.role === "user") {
            laterInput = true;
            continue;
        }
        if (row.role === "assistant" && !row.platform)
            return !laterInput && mailOpening(rows, i) ? { opening: row.id } : null;
    }
    return null;
}
const WAKE_POLL = 5000;
const MAX_FILES = 20, MAX_FILE_BYTES = 100 * 1024 * 1024;
const ATTACH_LIMIT_NOTICE = `Up to ${MAX_FILES} files, 100 MB each.`;
const GUEST_MAX_FILES = 5, GUEST_MAX_FILE_BYTES = 25000000;
const GUEST_TYPES = [".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".txt", ".md", ".csv", ".json"];
const GUEST_ATTACH_NOTICE = `Up to ${GUEST_MAX_FILES} files, 25 MB each: PDF, PNG, JPEG, GIF, WebP, .txt, .md, .csv or .json.`;
const guestType = (file: File) => GUEST_TYPES.some(ext => file.name.toLowerCase().endsWith(ext));
function attachmentRefusal(error: {
    status: number;
    message: string;
}): string {
    if (error.status === 413)
        return "file too large (max 100 MB)";
    if (error.status === 429 && /daily/i.test(error.message))
        return "daily attachment limit reached (resets within 24 h)";
    return error.message.replace(/\.$/, "") || "the file was refused";
}
const PREVIEWABLE = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/;
const offsetOf = (id: string) => {
    const [offset, index] = id.split(":").map(Number);
    return [Number.isFinite(offset) ? offset : 0, Number.isFinite(index) ? index : 0] as const;
};
const byOffset = (a: ChatEntry, b: ChatEntry) => {
    const [x, n] = offsetOf(a.id), [y, m] = offsetOf(b.id);
    return x - y || n - m;
};
const sameEntry = (a: ChatEntry, b: ChatEntry) => a.at === b.at && a.role === b.role && a.text === b.text && a.label === b.label && !!a.clipped === !!b.clipped && a.platform === b.platform && a.phase === b.phase;
function mergeRecorded(old: ChatEntry[], page: ChatEntry[]): ChatEntry[] {
    const byId = new Map(old.map(entry => [entry.id, entry]));
    let changed = false;
    for (const fresh of page) {
        const existing = byId.get(fresh.id);
        if (existing && sameEntry(existing, fresh))
            continue;
        byId.set(fresh.id, fresh);
        changed = true;
    }
    return changed ? [...byId.values()].sort(byOffset) : old;
}
const mailNumber = (row: ChatRow) => Number(row.id.slice(5)) || 0;
const GOTO_PAGES = 10;
function mergeMail(old: ChatRow[], fresh: ChatRow[]): ChatRow[] {
    const byId = new Map(old.map(row => [row.id, row]));
    let changed = false;
    for (const row of fresh) {
        const existing = byId.get(row.id);
        const merged = existing ? { ...row, at: existing.at ?? row.at, delivery: existing.delivery ?? row.delivery } : row;
        if (existing && sameEntry(existing, merged) && existing.delivery === merged.delivery && existing.replyTo === merged.replyTo && !!existing.automated === !!merged.automated && JSON.stringify(existing.dictated) === JSON.stringify(merged.dictated) && JSON.stringify(existing.files) === JSON.stringify(merged.files))
            continue;
        byId.set(row.id, merged);
        changed = true;
    }
    return changed ? [...byId.values()].sort((a, b) => mailNumber(a) - mailNumber(b)) : old;
}
function order(recorded: ChatEntry[], mail: ChatRow[], pending: ChatRow[]): ChatRow[] {
    const times = recorded.map(entry => (entry.at ? Date.parse(entry.at) : NaN));
    for (let i = 1; i < times.length; i++)
        if (!Number.isFinite(times[i]))
            times[i] = times[i - 1];
    for (let i = times.length - 2; i >= 0; i--)
        if (!Number.isFinite(times[i]))
            times[i] = times[i + 1];
    const rows = [
        ...recorded.map((entry, i) => ({ row: entry as ChatRow, at: Number.isFinite(times[i]) ? times[i] : 0 })),
        ...mail.map(row => ({ row, at: row.at ? Date.parse(row.at) || 0 : 0 })),
        ...pending.map(row => ({ row, at: row.at ? Date.parse(row.at) || 0 : 0 })),
    ];
    return rows.sort((a, b) => a.at - b.at).map(item => item.row);
}
const said = (text: string) => text.replace(/\n\nFiles: [^\n]*$/, "").replace(/\s+/g, " ").trim();
const gist = (text: string) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > 60 ? line.slice(0, 59) + "…" : line; };
function annotate(rows: ChatRow[], assistant: ResidentChat | null, cache: Map<string, {
    base: ChatRow;
    sig: string;
    row: ChatRow;
}>): ChatRow[] {
    if (!assistant)
        return rows;
    const owner = new Map(assistant.messages.map(m => [m.ledger_message_id, m]));
    const answers = new Map<number, string>();
    const replyFiles = new Map<number, ChatFile[]>();
    for (const f of assistant.reply_files ?? [])
        replyFiles.set(f.message_id, f.attachments);
    for (const m of assistant.messages) {
        for (const id of m.reply_ids)
            answers.set(id, m.source);
        for (const f of m.reply_files ?? [])
            replyFiles.set(f.message_id, f.attachments.map(a => ({ name: a.name, type: a.type, url: a.url, image: a.image, video: a.video, error: a.error })));
    }
    return rows.map(row => {
        const n = mailNumber(row), m = row.role === "user" ? owner.get(n) : undefined;
        const source = row.role === "user" ? m?.source : answers.get(n);
        const sent = row.role === "user" ? undefined : replyFiles.get(n);
        if (!m && !source && !sent)
            return row;
        const extra = {
            receipt: m?.receipt, receiptAt: m ? (m.receipt === "answered" ? m.answered_at : m.seen_at) : undefined,
            via: source === "telegram" ? "Telegram" : undefined,
            text: sent ? row.text.replace(/\n*Files: [^\n]*$/, "") : row.text,
            files: m?.attachments.length ? m.attachments.map(a => ({ name: a.name, type: a.type, url: a.url, image: a.image, error: a.error })) : sent ?? row.files,
            platform: m?.relay ? `For you #${m.relay.for_you} answered: ${gist(m.relay.answer)} → ${m.relay.asker_name}` : row.platform,
        };
        const sig = JSON.stringify(extra), hit = cache.get(row.id);
        if (hit && hit.base === row && hit.sig === sig)
            return hit.row;
        const next = { ...row, ...extra };
        cache.set(row.id, { base: row, sig, row: next });
        return next;
    });
}
function withWakes(rows: ChatRow[], wakes: OwnerWake[], name: string, now: number, cache: Map<string, {
    base: ChatRow;
    text: string;
    row: ChatRow;
}>): ChatRow[] {
    const lines = wakeLines(rows, wakes, name, now);
    if (!lines.size)
        return rows;
    return rows.map(row => {
        const line = lines.get(row.id);
        if (!line)
            return row;
        const hit = cache.get(row.id), text = `${line.tone}|${line.text}|${line.title}`;
        if (hit && hit.base === row && hit.text === text)
            return hit.row;
        const next = { ...row, wake: line };
        cache.set(row.id, { base: row, text, row: next });
        return next;
    });
}
const uuid = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
export function ownerRows(mail: LedgerMessage[], handle: string, notices: Parameters<typeof withAgentFiles>[2]): ChatRow[] {
    return mail.filter(m => (m.from_handle === "human" && !isForYouRelay(m)) || (m.from_handle === handle && m.to_addr === "human"))
        .map(m => ({ id: `mail-${m.id}`, at: m.ts, role: m.from_handle === "human" ? "user" as const : "assistant" as const,
        ...(m.owner_input?.possibly_automated ? { automated: true } : {}),
        ...(m.from_handle === "human" && m.reply_to ? { replyTo: m.reply_to } : {}),
        ...(m.from_handle === "human" && m.dictation ? { dictated: m.dictation } : {}),
        ...withAgentFiles(m, handle, notices),
        ...(m.owner_attachments?.length ? { files: m.owner_attachments } : {}),
        ...(m.guest_files?.length ? { files: m.guest_files } : {}) }));
}
export const SKELETON_DELAY = 150;
const FIRST_PAGE_WAIT = 10000;
export interface SwitchDraft {
    id: number;
    source: string;
    draft: string;
    files: ComposerFile[];
    reply: (ChatReply & {
        id?: number;
    }) | null;
}
export default function AgentChat({ agent, active, phoneSwitchSlot, switchDrafts }: {
    agent: LedgerAgent;
    active: boolean;
    phoneSwitchSlot?: HTMLElement | null;
    switchDrafts?: Map<string, SwitchDraft>;
}) {
    const running = isAgentRunning(agent);
    const [hit] = useState(() => {
        const cached = preloaded(agent);
        return cached && !running ? { ...cached, entries: [], before: null } : cached;
    });
    const [firstRows] = useState<ChatRow[]>(() => hit?.rows ?? (hit?.mail ? ownerRows(hit.mail, agent.handle, null) : []));
    const privatePending = useRef<string | null>(null), privateText = useRef("");
    const [privateHeld, setPrivateHeld] = useState(false);
    const [entries, setEntries] = useState<ChatEntry[]>(() => hit?.entries ?? []), [before, setBefore] = useState<number | null>(() => hit?.before ?? null);
    const [status, setStatus] = useState(agent.external ? "External guest" : "Connecting…"), [connected, setConnected] = useState(false);
    const [offlineWarn, setOfflineWarn] = useState(false);
    useEffect(() => {
        if (connected || agent.external) {
            setOfflineWarn(false);
            return;
        }
        const timer = window.setTimeout(() => setOfflineWarn(true), OFFLINE_WARN_MS);
        return () => window.clearTimeout(timer);
    }, [connected, agent.external]);
    const [olderLoading, setOlderLoading] = useState(false);
    const draftKey = `earmark.chat.draft.${agent.session_uuid || agent.handle}`;
    const [draft, setDraft] = useState(() => (agent.incognito ? "" : localStorage.getItem(draftKey) || ""));
    const tracker = useRef<InputTracker | null>(null);
    if (!tracker.current) {
        tracker.current = new InputTracker();
        tracker.current.app(draft);
    }
    const [reply, setReply] = useState<(ChatReply & {
        id?: number;
    }) | null>(null);
    const rowsRef = useRef<ChatRow[]>([]);
    const [sending, setSending] = useState(false), [delivery, setDelivery] = useState("");
    const phone = usePhoneWidth();
    const [ownerMail, setOwnerMail] = useState<ChatRow[]>(firstRows);
    const [pending, setPending] = useState<ChatRow[]>([]);
    const pendingRef = useRef(pending);
    pendingRef.current = pending;
    const sendGeneration = useRef(0);
    useEffect(() => () => { sendGeneration.current++; }, []);
    const [unseen, setUnseen] = useState(0);
    const socket = useRef<WebSocket | null>(null), feed = useRef<HTMLDivElement>(null);
    const pinned = useRef(!(hit?.scroll && !hit.scroll.pinned)), initial = useRef(true);
    const anchor = useRef<{
        height: number;
        top: number;
    } | null>(null);
    const savedTop = useRef(hit?.scroll?.top ?? 0), wasActive = useRef(false);
    const seeded = useRef(!!hit?.entries.length);
    const name = agent.display_name || agent.handle;
    const [ending, setEnding] = useState(false);
    const endChat = async () => {
        setEnding(true);
        try {
            await api.endIncognito(agent.handle);
            window.location.hash = "#chats";
        }
        catch (e) {
            setDelivery(e instanceof Error ? e.message : "Could not end the chat.");
            setEnding(false);
        }
    };
    const assistantHandle = useSyncExternalStore(subscribeResidentHandle, residentHandle);
    const resident = agent.external === 0 && !agent.incognito && agent.handle === assistantHandle;
    const [switchSlot, setSwitchSlot] = useState<HTMLSpanElement | null>(null);
    const switchable = !resident && !agent.external && !agent.incognito && !!agent.session_id && !!agent.session_uuid &&
        ["claude-code", "codex", "antigravity"].includes(agent.harness ?? "");
    const switching = useModelSwitch(agent, name, phone ? phoneSwitchSlot : switchSlot, active && switchable, switchable && !!switchDrafts?.has(agent.handle));
    const locked = switchable && switching.locked;
    const lockedRef = useRef(locked);
    lockedRef.current = locked;
    const attachable = !agent.incognito;
    const maxFiles = agent.external ? GUEST_MAX_FILES : MAX_FILES;
    const [assistant, setAssistant] = useState<ResidentChat | null>(null);
    const assistantRef = useRef<ResidentChat | null>(null);
    assistantRef.current = assistant;
    const speakCsrf = useCallback(() => assistantRef.current?.csrf_token ?? null, []);
    const speakable = resident && assistant?.speech?.available === true;
    const openCall = useCallback(() => {
        if (!residentHandle()) return;
        const target = callRoute("#resident");
        if (location.hash === target)
            window.dispatchEvent(new HashChangeEvent("hashchange"));
        else
            location.hash = target;
    }, []);
    const [notice, setNotice] = useState("");
    const pastedKey = `${draftKey}.pasted`;
    const [files, setFiles] = useState<ComposerFile[]>(() => attachable ? loadPasted(pastedKey).map(file => ({ id: uuid(), file, url: null })) : []);
    useLayoutEffect(() => {
        const sw = switching.latest;
        if (!switchDrafts || !sw || !switchable)
            return;
        const saved = switchDrafts.get(agent.handle);
        if (sw.session_id === agent.session_id && sw.target_harness !== agent.harness && sw.status !== "failed") {
            if (draft || files.length || reply)
                switchDrafts.set(agent.handle, { id: sw.id, source: sw.session_id, draft, files, reply });
            else
                switchDrafts.delete(agent.handle);
        }
        else if (saved) {
            switchDrafts.delete(agent.handle);
            if (sw.id === saved.id && sw.session_id === saved.source && sw.successor === agent.session_uuid && !draft && !files.length && !reply) {
                tracker.current?.app(saved.draft);
                setDraft(saved.draft);
                setFiles(saved.files);
                setReply(saved.reply);
            }
        }
    }, [switchDrafts, switching.latest, switchable, agent.handle, agent.harness, agent.session_id, agent.session_uuid, draft, files, reply]);
    useEffect(() => { if (attachable)
        savePasted(pastedKey, files.map(item => item.file)); }, [files, pastedKey, attachable]);
    const annotations = useRef(new Map<string, {
        base: ChatRow;
        sig: string;
        row: ChatRow;
    }>());
    const wakeable = !resident && !agent.incognito && !agent.external;
    const [wakes, setWakes] = useState<{
        list: OwnerWake[];
        at: number;
    }>(() => ({ list: hit?.wakes ?? [], at: 0 }));
    const wakeRows = useRef(new Map<string, {
        base: ChatRow;
        text: string;
        row: ChatRow;
    }>());
    const pendingDraft = useRef(draft);
    useEffect(() => {
        if (agent.incognito)
            return;
        pendingDraft.current = draft;
        const timer = setTimeout(() => localStorage.setItem(draftKey, pendingDraft.current), DRAFT_DEBOUNCE);
        return () => clearTimeout(timer);
    }, [draft, draftKey, agent.incognito]);
    useEffect(() => {
        if (agent.incognito)
            return;
        const flush = () => localStorage.setItem(draftKey, pendingDraft.current);
        window.addEventListener("pagehide", flush);
        return () => { window.removeEventListener("pagehide", flush); flush(); };
    }, [draftKey, agent.incognito]);
    useEffect(() => {
        if (!active || agent.external)
            return;
        let closed = false, timer: ReturnType<typeof setTimeout> | undefined, attempt = 0;
        const clearTranscript = () => {
            setEntries([]);
            setBefore(null);
            setPaged(false);
            initial.current = true;
            remember(agent, { entries: [], before: null });
        };
        if (!running && !agent.incognito)
            clearTranscript();
        const connect = () => {
            let history = false;
            setConnected(false);
            setStatus(attempt ? "Reconnecting…" : "Connecting…");
            const url = new URL(`/api/v1/chats/agent/${encodeURIComponent(agent.handle)}`, location.href);
            url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
            let ws: WebSocket;
            try {
                ws = socket.current = new WebSocket(url);
            }
            catch {
                socket.current = null;
                setStatus("Not live");
                timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)));
                return;
            }
            ws.onmessage = e => {
                if (closed || socket.current !== ws)
                    return;
                const msg = JSON.parse(e.data);
                if (msg.type === "private-input" && msg.request_id === privatePending.current) {
                    setSending(false);
                    if (msg.status === "submitted") {
                        setDraft(current => current === privateText.current ? "" : current);
                        privatePending.current = null;
                        setPrivateHeld(false);
                        setDelivery("Sent privately.");
                    }
                    else if (msg.status === "busy") {
                        privatePending.current = null;
                        setPrivateHeld(false);
                        setDelivery("Agent busy. Wait for its reply.");
                    }
                    else {
                        setPrivateHeld(true);
                        setDelivery("Delivery unconfirmed. Check before resending.");
                    }
                }
                if (msg.type === "ready") {
                    history = msg.history === true;
                    setConnected(true);
                    setStatus(history ? "Saved history" : "Live");
                    attempt = 0;
                    setTimeout(() => { if (!closed)
                        setPaged(true); }, FIRST_PAGE_WAIT);
                    if (agent.incognito && privatePending.current) {
                        setSending(false);
                        setPrivateHeld(true);
                        ws.send(JSON.stringify({ type: "private-status", request_id: privatePending.current }));
                    }
                }
                if (msg.type === "chat-page") {
                    const page = msg.page as ChatPage;
                    if (msg.older) {
                        const viewport = feed.current;
                        if (viewport)
                            anchor.current = { height: viewport.scrollHeight, top: viewport.scrollTop };
                    }
                    const replace = !msg.older && seeded.current;
                    seeded.current = false;
                    setEntries(old => replace ? page.entries : mergeRecorded(old, page.entries));
                    if (!msg.older && !history)
                        remember(agent, { entries: page.entries, before: page.before });
                    if (msg.older || initial.current) {
                        setBefore(page.before);
                        initial.current = false;
                    }
                    setOlderLoading(false);
                    setPaged(true);
                }
            };
            ws.onclose = e => {
                if (closed || socket.current !== ws)
                    return;
                setConnected(false);
                setOlderLoading(false);
                if (history || e.code === 4001)
                    clearTranscript();
                if (privatePending.current) {
                    setSending(false);
                    setPrivateHeld(true);
                    setDelivery("Connection lost. Check delivery before resending.");
                }
                setStatus(e.reason || "Disconnected");
                if (![1000, 1008, 4004].includes(e.code))
                    timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)));
            };
        };
        connect();
        return () => { closed = true; if (timer)
            clearTimeout(timer); socket.current?.close(); socket.current = null; };
    }, [active, agent.handle, agent.session_uuid, running]);
    useEffect(() => { if (hit?.mail && !hit.rows)
        void applyMail(hit.mail); }, []);
    useEffect(() => { if (ownerMail !== firstRows)
        remember(agent, { rows: ownerMail }); }, [ownerMail]);
    useEffect(() => {
        if (!active)
            return;
        return () => remember(agent, { scroll: { top: savedTop.current, pinned: pinned.current } });
    }, [active]);
    const [paged, setPaged] = useState(false);
    const [skeletonDue, setSkeletonDue] = useState(false);
    useEffect(() => { const timer = setTimeout(() => setSkeletonDue(true), SKELETON_DELAY); return () => clearTimeout(timer); }, []);
    const live = usePageVisible(active);
    const revision = useLedgerRevision();
    const applyMail = useCallback(async (mail: LedgerMessage[]) => {
        try {
            const sent = mentionsFiles(mail, agent.handle) ? await api.agentFiles(agent.handle).catch(() => null) : null;
            setOwnerMail(old => mergeMail(old, ownerRows(mail, agent.handle, sent?.notifications)));
        }
        catch { }
    }, [agent.handle]);
    const loadMail = useCallback(async () => {
        try {
            const mail = await api.ledgerMessages({ peer: agent.handle, participant: "human", view: "conversation" });
            remember(agent, { mail });
            await applyMail(mail);
        }
        catch { }
    }, [agent.handle, applyMail]);
    const loadAssistant = useCallback(async () => {
        if (!resident)
            return;
        try {
            const next = await api.residentChat();
            setAssistant(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
        }
        catch { }
    }, [resident]);
    const loadWakes = useCallback(async () => {
        if (!wakeable)
            return;
        try {
            const { wakes: list } = await api.ownerWakes(agent.handle);
            remember(agent, { wakes: list });
            setWakes(old => ({ list: JSON.stringify(old.list) === JSON.stringify(list) ? old.list : list, at: Date.now() }));
        }
        catch { }
    }, [wakeable, agent.handle]);
    const mailAt = useRef(0);
    const refreshMail = useCallback(() => { mailAt.current = Date.now(); void loadMail(); void loadAssistant(); void loadWakes(); }, [loadMail, loadAssistant, loadWakes]);
    useEffect(() => {
        if (!live || agent.incognito)
            return;
        const timer = setTimeout(refreshMail, Math.max(0, 1500 - (Date.now() - mailAt.current)));
        return () => clearTimeout(timer);
    }, [live, agent.incognito, refreshMail, revision]);
    useEffect(() => {
        if (!live || agent.incognito)
            return;
        const timer = setInterval(refreshMail, MAIL_FALLBACK);
        return () => clearInterval(timer);
    }, [live, agent.incognito, refreshMail]);
    useEffect(() => {
        if (!live || !resident)
            return;
        const timer = setInterval(loadAssistant, ASSISTANT_POLL);
        return () => clearInterval(timer);
    }, [live, resident, loadAssistant]);
    useEffect(() => {
        if (!pending.length || !ownerMail.length)
            return;
        const claimed = new Map<string, string>();
        for (const mail of ownerMail.filter(row => row.role === "user").sort((a, b) => mailNumber(a) - mailNumber(b))) {
            const id = mailNumber(mail);
            const match = pending.find(row => !claimed.has(row.id) && row.text === mail.text
                && (row.delivery === "sending" || row.delivery === "unconfirmed") && id > (row.sinceId ?? 0));
            if (match)
                claimed.set(match.id, mail.id);
        }
        if (!claimed.size)
            return;
        const saved = new Set(claimed.values());
        setPending(old => old.filter(row => !claimed.has(row.id)));
        setOwnerMail(old => old.map(row => saved.has(row.id) && row.delivery !== "saved" ? { ...row, delivery: "saved" as const } : row));
        const recovered = pending.filter(row => claimed.has(row.id) && row.delivery === "unconfirmed");
        if (recovered.length === 1)
            setDelivery(`Message #${claimed.get(recovered[0].id)?.slice(5)} was saved after all.`);
        else if (recovered.length)
            setDelivery(`${recovered.length} unconfirmed messages were saved after all.`);
    }, [ownerMail, pending]);
    const recorded = useMemo(() => {
        const replies = new Set(ownerMail.filter(row => row.role === "assistant").map(row => said(row.text)));
        const native = agent.harness === "codex" ? entries.flatMap(entry => { const helper = codexHelperEntry(entry); return helper ? [helper] : []; }) : entries;
        const kept = native.filter(entry => entry.label?.startsWith("helper: ") || entry.role !== "assistant" || (hasChatText(entry.text) && !replies.has(said(entry.text))));
        return kept.length === entries.length && kept.every((entry, i) => entry === entries[i]) ? entries : kept;
    }, [entries, ownerMail, agent.harness]);
    const mail = useMemo(() => annotate(ownerMail, assistant, annotations.current), [ownerMail, assistant]);
    const unanswered = useMemo(() => {
        const open = new Set((assistant?.messages ?? []).filter(m => m.receipt === "sent" || m.receipt === "delivered" || m.receipt === "seen").map(m => `mail-${m.ledger_message_id}`));
        return mail.filter(row => row.role === "user" && !row.platform && open.has(row.id));
    }, [mail, assistant]);
    useEffect(() => { if (!unanswered.length)
        setPendingOpen(false); }, [unanswered.length]);
    const ordered = useMemo(() => order(recorded, mail, pending), [recorded, mail, pending]);
    const allRows = useMemo(() => withWakes(ordered, wakes.list, name, wakes.at || Date.now(), wakeRows.current), [ordered, wakes, name]);
    const rows = useMemo(() => allRows.filter(row => !isWakeLine(row)), [allRows]);
    const working = workingAfterWake(allRows, { running, runtime_state: agent.runtime_state });
    const waiting = useMemo(() => {
        const now = Date.now(), open = new Set([...wakesByMessage(wakes.list).values()].filter(wake => wakeOpen(wake, now)).map(wake => wake.message_id));
        return open.size > 0 && awaitingRows(ordered).some(row => open.has(mailNumber(row)));
    }, [wakes, ordered]);
    useEffect(() => {
        if (!live || !waiting)
            return;
        const timer = setInterval(() => { void loadWakes(); }, WAKE_POLL);
        return () => clearInterval(timer);
    }, [live, waiting, loadWakes]);
    const groups = useMemo(() => foldIntoRuns(groupToolRuns(allRows), new Set([...foldedAfterReply(allRows), ...foldedNearReplies(allRows)]))
        .filter(group => group.kind !== "entry" || (!isWakeLine(group.entry) && group.entry.id !== working?.opening)), [allRows, working?.opening]);
    rowsRef.current = rows;
    const last = rows.length ? rows[rows.length - 1].id : "";
    const count = useRef(0);
    useLayoutEffect(() => {
        const viewport = feed.current;
        const shown = active && !wasActive.current;
        wasActive.current = active;
        if (!viewport || !active)
            return;
        if (shown && !pinned.current && !anchor.current) {
            viewport.scrollTop = savedTop.current;
            count.current = rows.length;
            return;
        }
        if (anchor.current) {
            viewport.scrollTop = anchor.current.top + viewport.scrollHeight - anchor.current.height;
            anchor.current = null;
            count.current = rows.length;
            return;
        }
        const added = rows.length - count.current;
        count.current = rows.length;
        if (pinned.current) {
            viewport.scrollTop = 1e9;
            setUnseen(0);
        }
        else if (added > 0)
            setUnseen(n => n + added);
    }, [last, rows.length, active]);
    useEffect(() => {
        const viewport = feed.current;
        if (!viewport || !active || typeof ResizeObserver !== "function")
            return;
        const observer = new ResizeObserver(() => { if (pinned.current)
            viewport.scrollTop = 1e9; });
        observer.observe(viewport);
        return () => observer.disconnect();
    }, [active]);
    const toLatest = () => {
        const viewport = feed.current;
        if (!viewport)
            return;
        pinned.current = true;
        setUnseen(0);
        const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: still ? "auto" : "smooth" });
    };
    const older = () => {
        if (socket.current?.readyState === WebSocket.OPEN && before !== null) {
            setOlderLoading(true);
            socket.current.send(JSON.stringify({ type: "chat-older", before }));
        }
    };
    const recover = useCallback((row: ChatRow) => {
        const back = parseReply(row.draft || "");
        if (back)
            setReply({ author: back.author, time: back.time, quote: back.quote });
        const { words } = restoredWords(back ? back.body : row.draft || "", row.sendFiles);
        tracker.current?.app(words);
        setDraft(current => (current ? `${current}\n\n${words}` : words));
        setPending(old => old.filter(item => item.id !== row.id));
        setOwnerMail(old => old.filter(item => item.id !== row.id));
        setDelivery(row.delivery === "refused" ? "Back in the composer." : "Back in the composer. It may already be saved; check before resending.");
    }, []);
    const dismiss = useCallback((row: ChatRow) => {
        setPending(old => old.filter(item => item.id !== row.id));
        setOwnerMail(old => old.filter(item => item.id !== row.id));
        setDelivery("Dismissed. Nothing was resent.");
    }, []);
    const sendDraft = () => {
        if (lockedRef.current)
            return;
        const heard = dictation.finish();
        if (heard === "busy")
            return;
        if (heard === null) {
            void send();
            return;
        }
        void heard.then(final => { if (final !== null)
            void send(final); });
    };
    const send = async (final?: string) => {
        if (lockedRef.current)
            return;
        const raw = final ?? draft, body = raw.trim();
        const over = (agent.incognito ? body : withReply(reply, body)).length > MESSAGE_MAX;
        if (over && !draftAttaches(raw))
            return;
        if ((!body && !files.length) || privateHeld || (agent.incognito && (!connected || sending)))
            return;
        setDelivery("");
        if (agent.incognito) {
            setSending(true);
            const id = uuid();
            privatePending.current = id;
            privateText.current = body;
            socket.current?.send(JSON.stringify({ type: "private-send", request_id: id, text: body }));
            return;
        }
        let attached = files, words = body, own = body;
        if (over) {
            const name = attachmentName("message", ".txt", new Date(), files.map(item => item.file.name));
            attached = [...files, { id: uuid(), file: textAttachment("message", raw, name), url: null }];
            ({ body: words, head: own } = attachedSummary(raw, name));
        }
        const text = withReply(reply, words || `Attached ${attached.length === 1 ? "1 file" : `${attached.length} files`}.`);
        tracker.current?.app(Array.from(text).length - Array.from(own).length);
        const input = tracker.current?.summary();
        tracker.current?.reset();
        const heard = over ? undefined : dictation.evidence(final ?? draft, text) ?? undefined;
        console.info(`earmark chat: send to ${agent.handle}: ${text.length} characters${over ? `, draft of ${raw.length} attached as ${attached[attached.length - 1].file.name}` : ""}, ${attached.length} file(s)`);
        const sinceId = ownerMail.reduce((highest, row) => Math.max(highest, mailNumber(row)), 0);
        const replyTo = agent.incognito ? undefined : chatReplyTo(rows, pendingRef.current, Date.now(), reply?.id, resident);
        console.info(`earmark chat: send to ${agent.handle} answers ${!replyTo ? "no message (no Reply, and no saved message under 30 min old to follow)" : replyTo === reply?.id ? `#${replyTo} (chosen reply)` : `#${replyTo} (the newest message, under 30 min)`}`);
        const bubble: ChatRow = { id: `pending-${uuid()}`, at: new Date().toISOString(), role: "user", text, delivery: "sending", sinceId,
            ...(replyTo ? { replyTo } : {}),
            clientKey: `web-${uuid()}`, sendFiles: attached.map(item => item.file), input, dictation: heard, typed: body ? withReply(reply, body) : "",
            files: attached.length ? attached.map(item => ({ name: item.file.name, type: item.file.type, url: item.url, image: !!item.url && item.file.type.startsWith("image/"), video: !!item.url && item.file.type.startsWith("video/") })) : undefined };
        setPending(old => [...old, bubble]);
        pendingRef.current = [...pendingRef.current, bubble];
        setDraft("");
        setFiles([]);
        setNotice("");
        setReply(null);
        pinned.current = true;
        void deliver(bubble);
    };
    const deliver = async (bubble: ChatRow) => {
        const key = bubble.id, generation = sendGeneration.current;
        const gone = () => sendGeneration.current !== generation || !pendingRef.current.some(item => item.id === key);
        let uploads = bubble.uploads ?? [];
        let uploading: File | null = null;
        try {
            const csrf = bubble.sendFiles?.length || uploads.length || agent.external ? assistantRef.current?.csrf_token ?? (await api.chatUploadAccess()).csrf_token : null;
            if (bubble.sendFiles?.length) {
                uploads = [...uploads];
                for (const file of bubble.sendFiles.slice(uploads.length)) {
                    const upload = resident ? api.residentUpload : api.chatUpload;
                    uploading = file;
                    uploads.push((await upload(file, csrf)).id);
                    uploading = null;
                    setPending(old => old.map(item => item.id === key ? { ...item, uploads: [...uploads] } : item));
                }
            }
            const request = { from: "human", to: agent.handle, kind: "instruction", body: bubble.text,
                expected_session_uuid: agent.session_uuid || undefined, client_request_id: bubble.clientKey,
                ...(bubble.replyTo ? { reply_to: bubble.replyTo } : {}),
                ...(bubble.input ? { input: bubble.input } : {}),
                ...(bubble.dictation ? { dictation: bubble.dictation } : {}),
                ...(uploads.length ? { attachments: uploads } : {}) };
            const result = await sendUntilAnswered(() => api.ledgerSend(request, csrf) as Promise<{
                id: number;
            }>, {
                cancelled: gone,
                onRetry: attempt => { if (attempt === 1)
                    setDelivery(RESENDING); },
            });
            if (sendGeneration.current !== generation)
                return;
            setDelivery(old => old === RESENDING ? "" : old);
            setPending(old => old.filter(item => item.id !== key));
            setOwnerMail(old => mergeMail(old, [{ id: `mail-${result.id}`, at: bubble.at, role: "user", text: bubble.text, delivery: "saved", files: bubble.files, ...(bubble.replyTo ? { replyTo: bubble.replyTo } : {}) }]));
        }
        catch (error) {
            if (gone()) {
                if (sendGeneration.current === generation)
                    setDelivery(old => old === RESENDING ? "" : old);
                return;
            }
            if (uploading && error instanceof ApiError && ((error.status >= 400 && error.status < 500 && error.status !== 408) || error.status === 507)) {
                unsendable(bubble, uploading, error);
                return;
            }
            const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && !resendable(error);
            const message = String(error instanceof Error ? error.message : error);
            setPending(old => old.map(item => item.id === key
                ? { ...item, uploads, delivery: refused ? "refused" : "unconfirmed", detail: message, draft: bubble.text }
                : item));
            setDelivery(refused ? `${message}. Not saved.` : `${message}. Not confirmed; check Messages before resending.`);
        }
    };
    const unsendable = (bubble: ChatRow, file: File, error: ApiError) => {
        setPending(old => old.filter(item => item.id !== bubble.id));
        pendingRef.current = pendingRef.current.filter(item => item.id !== bubble.id);
        const back = parseReply(bubble.typed ?? "");
        if (back)
            setReply({ author: back.author, time: back.time, quote: back.quote });
        const { words, files: picked } = restoredWords(back ? back.body : bubble.typed ?? "", bubble.sendFiles);
        if (words) {
            tracker.current?.app(words);
            setDraft(current => (current ? `${current}\n\n${words}` : words));
        }
        const sent = bubble.sendFiles ?? [];
        setFiles(old => [...sent.flatMap((item, i) => picked.includes(item) ? [{ id: uuid(), file: item,
                    url: bubble.files?.[i]?.url ?? (PREVIEWABLE.test(item.type) ? URL.createObjectURL(item) : null) }] : []), ...old]);
        const reason = attachmentRefusal(error);
        const text = generatedText(file)
            ? `Not sent: ${file.name}: ${reason}. The text is back in the composer.`
            : `Not sent: ${file.name}: ${reason}. Your message and files are back in the composer; remove the file to send the rest.`;
        console.warn(`earmark chat: upload refused for ${agent.handle}: ${file.name}: ${reason}`);
        setNotice(text);
        setDelivery(text);
    };
    const deliverer = useRef(deliver);
    deliverer.current = deliver;
    const retrySend = useCallback((row: ChatRow) => {
        if (lockedRef.current)
            return;
        setDelivery("");
        const sending = (old: ChatRow[]) => old.map(item => item.id === row.id ? { ...item, delivery: "sending" as const, detail: undefined } : item);
        setPending(sending);
        pendingRef.current = sending(pendingRef.current);
        void deliverer.current({ ...row, delivery: "sending" });
    }, []);
    useEffect(() => {
        if (agent.incognito)
            return;
        const again = () => {
            if (document.visibilityState !== "visible")
                return;
            for (const row of pendingRef.current)
                if (row.delivery === "unconfirmed" && row.clientKey)
                    retrySend(row);
        };
        window.addEventListener("online", again);
        document.addEventListener("visibilitychange", again);
        return () => { window.removeEventListener("online", again); document.removeEventListener("visibilitychange", again); };
    }, [agent.incognito, retrySend]);
    const startReply = useCallback((row: ChatRow) => {
        const author = row.role === "user" ? (/^(mail|pending)-/.test(row.id) ? "Owner" : "Session input") : row.label || name;
        const at = row.at ? new Date(row.at) : new Date();
        const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
        const quote = replyQuote(row.text);
        if (quote)
            setReply({ author, time, quote, ...(row.id.startsWith("mail-") && mailNumber(row) ? { id: mailNumber(row) } : {}) });
    }, [name]);
    const jump = useCallback((target: ChatReply, from: string) => {
        const said = (text: string) => text.replace(/\s+/g, " ").trim();
        const want = said(target.quote.replace(/…$/, "")).slice(0, 120);
        const list = rowsRef.current, at = list.findIndex(row => row.id === from), end = at < 0 ? list.length : at;
        const found = [...list.slice(0, end).reverse(), ...list.slice(end + 1)]
            .find(row => row.role !== "tool" && !row.platform && said(parseReply(row.text)?.body ?? row.text).startsWith(want));
        if (!found || !showRow(found.id))
            setDelivery("That message isn't loaded here.");
    }, []);
    const showRow = (id: string) => {
        const node = feed.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
        if (!node)
            return false;
        node.scrollIntoView({ block: "center", behavior: typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
        delete node.dataset.flash;
        void node.offsetWidth;
        node.dataset.flash = "";
        window.setTimeout(() => { delete node.dataset.flash; }, 1600);
        return true;
    };
    const [goTo, setGoTo] = useState<{
        id: number;
        n: number;
    } | null>(null);
    useEffect(() => {
        const read = () => { const id = chatMessageTarget(window.location.hash, agent.handle); if (id)
            setGoTo(old => ({ id, n: (old?.n ?? 0) + 1 })); };
        read();
        window.addEventListener("hashchange", read);
        return () => window.removeEventListener("hashchange", read);
    }, [agent.handle]);
    const ownerMailRef = useRef(ownerMail);
    ownerMailRef.current = ownerMail;
    useEffect(() => {
        if (!goTo || !active)
            return;
        let cancelled = false;
        const { id } = goTo, row = `mail-${id}`;
        const painted = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const land = () => {
            const node = feed.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(row)}"]`);
            if (!node)
                return false;
            pinned.current = false;
            feed.current?.querySelectorAll<HTMLElement>("[data-linked]").forEach(other => { delete other.dataset.linked; });
            node.dataset.linked = "";
            showRow(row);
            return true;
        };
        const done = (where: "chat" | "channels", detail: string) => {
            console.info(`earmark chat: go to message ${id} in ${agent.handle}: ${where === "chat" ? "shown in the chat" : "opened in Channels"} (${detail})`);
            setGoTo(null);
            if (chatMessageTarget(window.location.hash, agent.handle) !== id)
                return;
            if (where === "chat")
                history.replaceState(history.state, "", window.location.hash.split("?")[0].toLowerCase() === "#resident" ? "#resident" : chatHref(agent.handle));
            else
                window.location.replace(messageHref(id));
        };
        void (async () => {
            await painted();
            if (cancelled)
                return;
            if (land())
                return done("chat", "already loaded");
            let cursor = ownerMailRef.current.reduce((low, r) => { const n = mailNumber(r); return n > 0 && n < low ? n : low; }, Infinity);
            for (let page = 1; page <= GOTO_PAGES; page++) {
                if (cursor <= id)
                    return done("channels", "loaded here but not a chat row");
                let mail: LedgerMessage[];
                try {
                    mail = await api.ledgerMessages({ peer: agent.handle, participant: "human", view: "conversation", ...(Number.isFinite(cursor) ? { before: String(cursor) } : {}) });
                }
                catch (e) {
                    if (!cancelled)
                        done("channels", `older page ${page} not read: ${(e as Error).message}`);
                    return;
                }
                if (cancelled)
                    return;
                await applyMail(mail);
                await painted();
                if (cancelled)
                    return;
                if (land())
                    return done("chat", `after reading ${page} more ledger page${page === 1 ? "" : "s"}`);
                if (!mail.length)
                    return done("channels", "no older messages here");
                cursor = Math.min(cursor, ...mail.map(m => m.id));
            }
            done("channels", `not within ${GOTO_PAGES} older pages`);
        })();
        return () => { cancelled = true; };
    }, [goTo, active]);
    const [pendingOpen, setPendingOpen] = useState(false);
    const recall = () => {
        const last = [...pending].reverse().find(row => row.draft && (row.delivery === "refused" || row.delivery === "unconfirmed"));
        if (!last)
            return false;
        recover(last);
        return true;
    };
    const draftAttaches = (text: string) => attachable && files.length < maxFiles && !textFileProblem(text);
    const pasteText = (text: string, after: number) => {
        if (!attachable || files.length >= maxFiles || !pasteGoesToFile(text, after, MESSAGE_MAX))
            return false;
        const name = attachmentName("pasted", looksLikeMarkdown(text) ? ".md" : ".txt", new Date(), files.map(item => item.file.name));
        console.info(`earmark chat: paste of ${text.length} characters attached as ${name}`);
        setFiles(old => [...old, { id: uuid(), file: textAttachment("paste", text, name), url: null }]);
        setNotice("");
        return true;
    };
    const addFiles = (picked: File[]) => {
        if (locked)
            return;
        const room = maxFiles - files.length;
        const fit = picked.filter(file => agent.external ? file.size <= GUEST_MAX_FILE_BYTES && guestType(file) : file.size <= MAX_FILE_BYTES).slice(0, Math.max(0, room));
        setNotice(fit.length < picked.length ? agent.external ? GUEST_ATTACH_NOTICE : ATTACH_LIMIT_NOTICE : "");
        setFiles(old => [...old, ...fit.map(file => ({ id: uuid(), file, url: PREVIEWABLE.test(file.type) ? URL.createObjectURL(file) : null }))]);
    };
    const dictation = useDictation({ value: draft, onChange: setDraft, tracker: tracker.current, onError: setNotice, maxLength: MESSAGE_MAX });
    useLayoutEffect(() => { if (!active || locked)
        dictation.halt(); }, [active, locked]);
    const editDraft = (value: string) => { dictation.halt(); setDraft(value); };
    const [dropping, setDropping] = useState(false);
    const dragDepth = useRef(0);
    const carriesFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");
    const dropTarget = attachable ? {
        onDragEnter: (event: React.DragEvent) => { if (!carriesFiles(event))
            return; event.preventDefault(); if (locked)
            return; dragDepth.current += 1; setDropping(true); },
        onDragOver: (event: React.DragEvent) => { if (!carriesFiles(event))
            return; event.preventDefault(); event.dataTransfer.dropEffect = locked ? "none" : "copy"; },
        onDragLeave: (event: React.DragEvent) => { if (!carriesFiles(event))
            return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current)
            setDropping(false); },
        onDrop: (event: React.DragEvent) => {
            if (!carriesFiles(event))
                return;
            event.preventDefault();
            dragDepth.current = 0;
            setDropping(false);
            if (event.dataTransfer.files.length)
                addFiles(Array.from(event.dataTransfer.files));
        },
    } : {};
    const modelLabel = headerModelLabel(agent);
    const accountKey = !agent.incognito && !agent.external ? agentAccountKey(agent) : null;
    const subscriptions = useLiveRead("chat:subscriptions", () => subscriptionApi.status(), { active: active && !phone && !!accountKey, everyMs: 60000, maxAgeMs: 30000 });
    const liveAccount = accountKey && subscriptions.data ? agentAccount(agent, subscriptions.data.devices, Date.now()) : undefined;
    useEffect(() => { if (accountKey && liveAccount !== undefined)
        rememberAgentAccount(accountKey, liveAccount); }, [accountKey, liveAccount]);
    const account = !accountKey ? null : liveAccount !== undefined ? liveAccount : lastKnownAgentAccount(accountKey);
    const accountPart = account ? <AgentAccount account={account}/> : account === undefined && !subscriptions.error ? <AgentAccountSkeleton /> : null;
    const privateBlocked = agent.incognito && (!connected || sending);
    const state = resident ? assistant?.state : undefined;
    const lastTool = state?.kind === "working" && !state.detail ? [...recorded].reverse().find(entry => entry.role !== "user") : undefined;
    const doing = state?.detail ?? (lastTool?.role === "tool" ? lastTool.label : undefined);
    const runningUnread = running && agent.harness === "antigravity";
    const savedHint = status === "Saved history" ? "Agent stopped. Send a message to bring it back." : "";
    const hint = switching.locked ? "Messaging paused while the model switches." : agent.incognito
        ? "Private · not in inbox or wiki"
        : agent.external
            ? "Direct conversation, separate from Resident's."
            : connected
                ? savedHint
                : runningUnread
                    ? "Running. Its transcript isn't shown here yet; messages still reach the inbox."
                    : "No live transcript. Messages still reach the inbox.";
    return <section className={`agent-conversation${resident ? " resident" : ""}${agent.external ? " external" : ""}${dropping ? " dropping" : ""}`} hidden={!active} aria-label={`${name} chat`} data-connected={connected ? "" : undefined} {...dropTarget}>
    {dropping && <div className="agent-chat-drop" aria-hidden="true"><Icon name="clip" size={18}/>Drop files to attach</div>}
    <header className="terminal-heading">
      <div className="terminal-context">
        
        
        <span className="agent-chat-identity" title={name}><span className="chat-avatar-wrap"><AgentAvatar name={name} picture={agent.avatar_url}/><AgentPresence agent={agent}/></span><b>{name}</b></span>
        {state && (state.kind === "queued"
            ? <button type="button" className={`agent-chat-state ${state.kind}`} aria-expanded={pendingOpen} onClick={() => setPendingOpen(open => !open)}>{state.label}</button>
            : <span className={`agent-chat-state ${state.kind}`} title={state.checked_at ? `Checked ${new Date(state.checked_at).toLocaleTimeString()}` : undefined}>
            {state.label}{doing && <span className="agent-chat-state-detail"> · {doing}</span>}
            {state.kind === "working" && state.pending > 0 && <button type="button" className="agent-chat-state-more" aria-expanded={pendingOpen} onClick={() => setPendingOpen(open => !open)}> · {state.pending} to answer</button>}
          </span>)}
        
        {(agent.incognito || agent.external || (!connected && runningUnread)) && <span role="status" className={`agent-chat-link${agent.external ? " offline" : ""}`}>
          {agent.incognito ? (agent.external || (!connected && runningUnread) ? "Incognito · " : "Incognito") : ""}{agent.external ? status : !connected && runningUnread ? "Running" : ""}</span>}
        <span className="terminal-device">{agent.machine}</span>
        <span className="terminal-harness">{harnessName(agent.harness) ?? ""}</span>
        
        
        {modelLabel && <span className="terminal-model" title={modelLabel.title} aria-label={modelLabel.text}><span>{modelLabel.model}</span>{modelLabel.effort && <span>· {modelLabel.effort}</span>}{accountPart}</span>}
        {!modelLabel && accountPart && <span className="agent-account-strip">{accountPart}</span>}
        {!phone && <span className="model-switch-slot" ref={setSwitchSlot}/>}
        
        
        {!phone && canNudge(agent, resident, running) && <NudgeButton handle={agent.handle} name={name}/>}
        
        {offlineWarn && <span className="agent-chat-offline" role="img" aria-label={`Not connected: ${status}`} title={`Not connected: ${status}. Retrying.`}><Icon name="alert" size={14}/></span>}
        {!agent.incognito && !agent.external && <span className="agent-chat-info"><AgentInfo name={name} description={agentAbout(agent)} agent={agent}/></span>}
        {agent.incognito && <button type="button" className="btn secondary small agent-chat-end" disabled={ending} onClick={() => { if (!ending && window.confirm("End this private chat? It closes and leaves your list."))
            void endChat(); }}>{ending ? "Ending…" : "End chat"}</button>}
      </div>
    </header>
    {!resident && !agent.external && !agent.incognito && <div className="agent-chat-removal"><AgentRemoval agent={agent}/></div>}
    {switching.controls}
    {pendingOpen && unanswered.length > 0 && <ul className="agent-chat-pending" aria-label="Messages Resident hasn't answered yet">
      {unanswered.map(row => <li key={row.id}><button type="button" onClick={() => { setPendingOpen(false); if (!showRow(row.id))
                setDelivery("That message isn't loaded here."); }}>
        <span>{(replyBody(row.text).split("\n").find(line => line.trim()) ?? "").slice(0, 120)}</span>{row.at && <time dateTime={row.at}>{new Date(row.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
      </button></li>)}
    </ul>}
    <div className="agent-chat-stream">
      <div className="agent-chat-feed" ref={feed} onScroll={() => {
            const node = feed.current!;
            if (!active)
                return;
            savedTop.current = node.scrollTop;
            pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
            if (pinned.current && unseen)
                setUnseen(0);
        }}>
        {before !== null && <button className="btn secondary small agent-chat-older" disabled={olderLoading || !connected} onClick={older}>{olderLoading ? "Loading…" : "Earlier messages"}</button>}
        {!rows.length && ((connected ? !paged : /^(Re)?[Cc]onnecting/.test(status)) ? skeletonDue && <SkeletonList shape="bubble" count={4} label="Loading messages"/> : <p className="muted">{connected || agent.external ? "No messages yet." : status}</p>)}
        {groups.map((group, index) => {
            if (group.kind === "tools")
                return <ToolRun key={group.id} steps={group.steps} replied={group.replied}/>;
            const previous = groups[index - 1], next = groups[index + 1];
            return <AgentChatMessage key={group.entry.id} row={group.entry} name={name} agent={agent} grouped={previous?.kind === "entry" && continues(previous.entry, group.entry)} nextStatus={next?.kind === "entry" ? runStatus(group.entry, next.entry) : null} onRecover={locked ? undefined : recover} onDismiss={dismiss} onRetry={locked ? undefined : retrySend} onReply={agent.incognito || locked ? undefined : startReply} onJump={jump} onSpeak={speakable ? speakCsrf : undefined}/>;
        })}
        {working && <div className="agent-chat-working" role="status" aria-live="polite">
          <span className="agent-chat-working-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="agent-chat-working-still" aria-hidden="true">working…</span>
          <span className="agent-chat-working-label">{name} is working…</span>
        </div>}
      </div>
      {!!unseen && <button type="button" className="agent-chat-jump" onClick={toLatest}>
        {unseen === 1 ? "1 new message" : `${unseen} new messages`}<Icon name="chevron" size={12}/>
      </button>}
    </div>
    <AgentChatComposer id={`chat-${agent.handle}`} name={name} value={draft} onChange={editDraft} tracker={tracker.current} onSend={sendDraft} locked={locked} canSend={(!!draft.trim() || !!files.length) && !privateHeld && !privateBlocked} hint={hint} limit={{ length: (agent.incognito ? draft.trim() : withReply(reply, draft.trim())).length, max: MESSAGE_MAX, attaches: draftAttaches(draft) }} status={delivery || undefined} announceOnly={!agent.incognito} notice={notice || undefined} onRecall={recall} dragging={dropping} {...(resident && CALLS_ENABLED ? { call: { onOpen: openCall } } : {})} {...(agent.incognito ? {} : { dictation: dictation.control })} reply={reply && { author: reply.author, excerpt: reply.quote.split("\n").find(line => line.trim()) ?? "" }} onCancelReply={() => setReply(null)} {...(attachable ? { files, onFiles: addFiles, onPasteText: pasteText, ...(agent.external ? { accept: GUEST_TYPES.join(",") } : {}), onRemoveFile: (id: string) => setFiles(old => old.filter(item => { if (item.id === id && item.url)
            URL.revokeObjectURL(item.url); return item.id !== id; })) } : {})}>
      {privateHeld && <div className="agent-chat-held">
        <button type="button" className="btn secondary small" disabled={!connected} onClick={() => {
                if (privatePending.current)
                    socket.current?.send(JSON.stringify({ type: "private-status", request_id: privatePending.current }));
            }}>Check delivery</button>
        <button type="button" className="btn secondary small" onClick={() => {
                privatePending.current = null;
                setPrivateHeld(false);
                setDraft("");
                setDelivery("Draft dismissed. Confirm delivery before retrying.");
            }}>Dismiss draft</button>
      </div>}
    </AgentChatComposer>
  </section>;
}
