import AgentDescription, { agentSummary } from "../components/AgentDescription";
import { useNavigationRoot } from "../navigation";
import { createPortal } from "react-dom";
import Icon from "../components/Icon";
import useWorkspaceViewport from "../components/useWorkspaceViewport";
import usePageVisible from "../components/usePageVisible";
import { coalescer } from "../coalesce";
import { useLedgerRevision } from "../live";
import { homeView, messageHref, messagesHref } from "../homeRoute";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, conversationUrl, DIRECTORY_COMPLETE, fmtWhen, type LedgerAgent, type LedgerChannel, type LedgerDirectConversation, type LedgerMessage, type Project } from "../api";
import Modal from "../components/Modal";
import ChatComposer from '../components/ChatComposer';
import ChannelReference from '../components/ChannelReference';
import WorkspaceSearch from '../components/WorkspaceSearch';
import CatchUp from '../components/CatchUp';
import { MessageActions, ThreadControls, SaveThreadNote } from '../components/ChatExtras';
import DictatedChip, { dictatedText } from '../components/DictatedChip';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import AgentAvatar from "../components/AgentAvatar";
import AgentName from "../components/AgentName";
import AgentPresence, { isAgentRunning, usePresenceClock } from "../components/AgentPresence";
import AgentInfo from "../components/AgentInfo";
import AgentLocation from "../components/AgentLocation";
import useChatReadState from "../components/useChatReadState";
import { threadFeed } from "../components/chatThreads";
import { SkeletonList } from "../components/Skeleton";
import { isForYouRelay } from "../forYouRelay";
import { lastKnownJson, readList } from "../lastKnown";
export function addrLabel(to: string, projects: Project[]): string {
    if (to === "all")
        return "#general";
    if (to.startsWith("machine:"))
        return `#${to.slice(8)}`;
    if (to.startsWith("project:"))
        return `#${projects.find((p) => String(p.id) === to.slice(8))?.name ?? to.slice(8)}`;
    if (to.startsWith("channel:"))
        return `#${to.slice(8)}`;
    if (to.startsWith("session:"))
        return `session ${to.slice(8, 16)}`;
    return `@${to}`;
}
const nameOf = (m: LedgerMessage) => m.from_handle === "human" ? "Owner" : m.display_name ?? m.from_handle;
const directKey = (participants: string[]) => participants.includes('human')
    ? `dm:${participants.find(h => h !== 'human') || 'human'}`
    : 'between:' + [...participants].sort().map(encodeURIComponent).join(':');
const directPair = (key: string): string[] | null => {
    if (!key.startsWith('between:'))
        return null;
    try {
        const pair = key.slice(8).split(':').map(decodeURIComponent);
        return pair.length === 2 && pair.every(Boolean) ? pair : null;
    }
    catch {
        return null;
    }
};
const MessageBody = memo(function MessageBody({ body }: {
    body: string;
}) {
    return <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{ img: ({ alt }) => <span className="muted">[Image: {alt || "attachment"}]</span>, a: ({ href, children }) => <a href={href} {...(href?.startsWith('#') ? {} : { target: '_blank', rel: 'noreferrer' })}>{children}</a> }}>{body}</Markdown>;
});
const Message = memo(function Message({ message: m, agent, onThread, activityRoot, threadId, highlighted }: {
    message: LedgerMessage;
    agent?: LedgerAgent;
    onThread?: (id: number) => void;
    activityRoot?: LedgerMessage;
    threadId?: number;
    highlighted: boolean;
    minute: number;
}) {
    const [expanded, setExpanded] = useState(false);
    const participates = /^(all$|project:|channel:|machine:)/.test(m.to_addr) || m.from_handle === 'human' || m.to_addr === 'human';
    const long = m.body.length > 500 || m.body.split("\n").length > 5;
    return (<article data-message-id={m.id} className={`chat-message ${highlighted ? "chat-linked" : ""} ${m.attention ? "chat-attention" : ""}`}>
      <AgentAvatar name={nameOf(m)}/>
      <div className="chat-message-main">
        <div className="chat-byline">
          <b title={`@${m.from_handle}`}><AgentName name={nameOf(m)} agent={agent ?? (m.agent_external ? { external: m.agent_external } : undefined)} project={m.agent_project} decorated={!["human", "earmark"].includes(m.from_handle)}/></b>
          <AgentInfo agent={agent} name={nameOf(m)} description={m.from_handle === "human" ? "Owner" : m.agent_description?.trim() || m.agent_purpose?.trim() || m.agent_bio?.trim() || "No description."}/>
          {!["human", "earmark"].includes(m.from_handle) && <AgentLocation name={nameOf(m)} agent={agent}/>}
          <time className="muted small" dateTime={m.ts} title={new Date(m.ts).toLocaleString()}>{fmtWhen(m.ts)}</time>
        </div>
        {activityRoot && <button className="chat-thread-context" onClick={() => onThread?.(threadId ?? m.reply_to ?? m.id)}>↳ In <AgentName name={nameOf(activityRoot)} project={activityRoot.agent_project} decorated={!["human", "earmark"].includes(activityRoot.from_handle)}/>’s thread <span>{activityRoot.body.replace(/\s+/g, " ").slice(0, 100)}</span></button>}
        <div className={activityRoot || (long && !expanded) ? "chat-body msg-clamp" : "chat-body"}><MessageBody body={m.from_handle === "human" ? dictatedText(m.body, m.dictation) : m.body}/></div>
        {m.from_handle === "human" && m.dictation && <DictatedChip dictation={m.dictation} body={m.body}/>}
        {!!m.mentions?.length && <p className="chat-mention-summary small">Mentions {m.mentions.map(h => h === 'human' ? 'Owner' : '@' + h).join(', ')}</p>}
        {!activityRoot && long && <button className="linkish small" onClick={() => setExpanded(!expanded)}>{expanded ? "Collapse" : "Expand"}</button>}
        {onThread && <button className="linkish small chat-reply" onClick={() => onThread(threadId ?? m.reply_to ?? m.id)}>
          {activityRoot ? "View thread" : m.reply_count ? `${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"}` : m.reply_to ? `Reply to #${m.reply_to}` : participates ? "Reply" : "View thread"}
        </button>}
        <MessageActions message={m} canReact={participates} onChanged={() => window.dispatchEvent(new Event('earmark:message-change'))}/>
      </div>
    </article>);
});
const VIEWS = [{ id: "conversation", label: "Conversation" }, { id: "attention", label: "Needs a look" },
    { id: "status", label: "Status" }, { id: "history", label: "History" }];
export default function Messages({ active = true, mobileSlot }: {
    active?: boolean;
    mobileSlot?: HTMLElement | null;
}) {
    const [mobileTools, setMobileTools] = useState(false);
    const room = useWorkspaceViewport<HTMLDivElement>(active);
    const activeRef = useRef(active);
    activeRef.current = active;
    const [mobileChannels, setMobileChannels] = useState(false);
    const live = usePageVisible(active);
    const revision = useLedgerRevision();
    const minute = Math.floor(usePresenceClock(live) / 60000);
    const linkedId = Number(new URLSearchParams(window.location.hash.split("?")[1]).get("message"));
    const [agents, setAgents] = useState<LedgerAgent[]>([]);
    const agentsByHandle = useMemo(() => new Map(agents.map((a) => [a.handle, a])), [agents]);
    const [channels, setChannels] = useState<LedgerChannel[]>([]);
    const [directConversations, setDirectConversations] = useState<LedgerDirectConversation[]>([]);
    const [selected, setSelected] = useState(() => localStorage.getItem("earmark.channel") ?? "all");
    const selectedRef = useRef(selected);
    selectedRef.current = selected;
    const [view, setView] = useState("conversation");
    const [messages, setMessages] = useState<LedgerMessage[]>([]);
    const [context, setContext] = useState<LedgerMessage[]>([]);
    const [statuses, setStatuses] = useState<LedgerMessage[]>([]);
    const [q, setQ] = useState("");
    const [error, setError] = useState("");
    const [loaded, setLoaded] = useState(false);
    const [older, setOlder] = useState(false);
    const [newChannel, setNewChannel] = useState(false);
    const [showTeam, setShowTeam] = useState(false);
    const [showSearch, setShowSearch] = useState(false);
    const [savingNote, setSavingNote] = useState<LedgerMessage | null>(null);
    const [directoryQuery, setDirectoryQuery] = useState("");
    const [showAll, setShowAll] = useState(false);
    const [thread, setThread] = useState<{
        message: LedgerMessage;
        parent: LedgerMessage | null;
        replies: LedgerMessage[];
    } | null>(null);
    const [newer, setNewer] = useState<{
        first: number;
        last: number;
        count: number;
        capped: boolean;
    } | null>(null);
    const [dismissedNewer, setDismissedNewer] = useState(0);
    const generation = useRef(0);
    const directoryGeneration = useRef(0);
    const newerGeneration = useRef(0);
    const threadRequest = useRef(0);
    const seen = useRef({ directory: false, conversation: false });
    const [directoryReady, setDirectoryReady] = useState(false);
    const loadedFor = useRef("");
    const loadedRequest = useRef("");
    const { read, markRead } = useChatReadState();
    const threadTarget = useRef<number | null>(null);
    const streamRef = useRef<HTMLDivElement>(null);
    const scrollRequest = useRef<{
        older: boolean;
        follow: boolean;
        top: number;
        height: number;
    } | null>(null);
    const peer = selected.startsWith("dm:") ? selected.slice(3) : null;
    const pair = useMemo(() => directPair(selected), [selected]);
    const participantAgent = (handle: string) => agentsByHandle.get(handle) ?? (handle.startsWith('session:') ? agents.find(a => a.session_uuid === handle.slice(8)) : undefined);
    const participantName = (handle: string) => handle === 'human' ? 'Owner' : participantAgent(handle)?.display_name || (handle.startsWith('session:') ? `Session ${handle.slice(8, 16)}` : handle);
    const conversationName = (participants: string[]) => participants.map(participantName).join(' ↔ ');
    const personalDMs = new Map(directConversations.filter(c => c.participants.includes('human')).map(c => [directKey(c.participants), c]));
    const channel = channels.find((c) => c.address === selected);
    const agent = agents.find((a) => a.handle === peer);
    const label = pair ? conversationName(pair) : peer ? agent?.display_name ?? peer : `#${channel?.name ?? "general"}`;
    const to = peer ?? selected;
    const grouped = view === "conversation" && !q;
    const visible = useMemo(() => messages.filter((m) => !isForYouRelay(m)), [messages]);
    const feed = useMemo(() => threadFeed(visible, context.filter((m) => !isForYouRelay(m))), [visible, context]);
    const loadDirectory = useCallback(async (fresh = false) => {
        const version = ++directoryGeneration.current;
        try {
            const [a, ch, s, d] = await Promise.all([api.ledgerAgents(fresh), api.ledgerChannels(), api.ledgerStatuses(), api.ledgerDirectConversations()]);
            if (version !== directoryGeneration.current)
                return;
            const lists = [readList(a, "agents"), readList(ch, "channels"), readList(s, "status"), readList(d, "conversations")] as const;
            seen.current.directory = true;
            setDirectoryReady(true);
            setAgents(lists[0]);
            setChannels(lists[1]);
            setStatuses(lists[2]);
            setDirectConversations(lists[3]);
        }
        catch (e) {
            if (version === directoryGeneration.current)
                setError(String(e));
        }
    }, []);
    const params = useCallback(() => ({ ...(pair ? { participant: pair[0], peer: pair[1] } : peer ? { peer } : { to: selected }), view, ...(q ? { q } : {}) }), [selected, peer, pair, view, q]);
    const load = useCallback(async (before?: number) => {
        const version = ++generation.current;
        try {
            if (view === 'reference' || view === 'attention') {
                setLoaded(true);
                return;
            }
            const request = { ...params(), ...(before ? { before: String(before) } : {}) };
            const page = grouped ? await api.ledgerConversation(request) : { messages: await api.ledgerMessages(request), context: [] };
            const rows = page.messages;
            if (version !== generation.current)
                return;
            seen.current.conversation = true;
            loadedFor.current = selected;
            loadedRequest.current = JSON.stringify(params());
            const stream = streamRef.current;
            if (stream)
                scrollRequest.current = { older: Boolean(before), follow: stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60,
                    top: stream.scrollTop, height: stream.scrollHeight };
            setMessages((prev) => before ? [...prev, ...rows.filter((r) => !prev.some((p) => p.id === r.id))] : rows);
            setContext((prev) => before ? [...prev, ...page.context.filter((r) => !prev.some((p) => p.id === r.id))] : page.context);
            setOlder(rows.length === 100);
            setLoaded(true);
            setError("");
        }
        catch (e) {
            if (version === generation.current)
                setError(String(e));
        }
    }, [params, grouped, selected, view]);
    useEffect(() => {
        const known = <T,>(url: string) => lastKnownJson<T>(url);
        void Promise.all([known<LedgerAgent[]>("/api/v1/ledger/agents"), known<LedgerChannel[]>("/api/v1/ledger/channels"),
            known<LedgerMessage[]>("/api/v1/ledger/statuses"), known<LedgerDirectConversation[]>("/api/v1/ledger/conversations")]).then(([a, ch, s, d]) => {
            if (seen.current.directory || !a || !ch || !d || ![a.data, ch.data, d.data].every(Array.isArray))
                return;
            setAgents(a.data);
            setChannels(ch.data);
            setStatuses(Array.isArray(s?.data) ? s.data : []);
            setDirectConversations(d.data);
            setDirectoryReady(true);
        });
        const first: Record<string, string> | null = selected.startsWith("dm:") ? { peer: selected.slice(3) } : directPair(selected) ? null : { to: selected };
        if (first)
            void known<{
                messages: LedgerMessage[];
                context: LedgerMessage[];
            }>(conversationUrl({ ...first, view: "conversation" })).then((hit) => {
                if (!hit || seen.current.conversation || !Array.isArray(hit.data?.messages))
                    return;
                scrollRequest.current = { older: false, follow: true, top: 0, height: 0 };
                setMessages(hit.data.messages);
                setContext(Array.isArray(hit.data.context) ? hit.data.context : []);
                setLoaded(true);
            });
    }, []);
    const directoryReads = useRef<ReturnType<typeof coalescer> | null>(null);
    useEffect(() => {
        if (!live)
            return;
        const reads = coalescer(() => void loadDirectory(), 5000);
        directoryReads.current = reads;
        reads.request();
        const timer = setInterval(() => reads.request(), 10000);
        const complete = () => void loadDirectory();
        window.addEventListener(DIRECTORY_COMPLETE, complete);
        return () => { clearInterval(timer); reads.cancel(); window.removeEventListener(DIRECTORY_COMPLETE, complete); if (directoryReads.current === reads)
            directoryReads.current = null; };
    }, [loadDirectory, live]);
    useEffect(() => { if (!live || revision === null)
        return; directoryReads.current?.request(); }, [revision, live]);
    const highestShown = useMemo(() => messages.reduce((top, m) => (m.id > top ? m.id : top), 0), [messages]);
    const held = view === "conversation" && (!!q || messages.length > 100);
    const scopeKey = useMemo(() => JSON.stringify(params()), [params]);
    const landing = useRef({ scope: scopeKey, held, highest: highestShown });
    landing.current = { scope: scopeKey, held, highest: highestShown };
    const confirmNewer = useCallback(async () => {
        if (!highestShown)
            return;
        const scope = scopeKey, version = ++newerGeneration.current;
        try {
            const rows = await api.ledgerMessages({ ...params(), after: String(highestShown) });
            if (version !== newerGeneration.current)
                return;
            const now = landing.current;
            if (!now.held || now.scope !== scope || now.highest !== highestShown)
                return;
            const fresh = rows.filter((m) => m.id > highestShown);
            setNewer(fresh.length ? { first: Math.min(...fresh.map((m) => m.id)), last: Math.max(...fresh.map((m) => m.id)),
                count: fresh.length, capped: rows.length === 100 } : null);
        }
        catch { }
    }, [params, scopeKey, highestShown]);
    useEffect(() => {
        if (!live || !held) {
            setNewer(null);
            return;
        }
        void confirmNewer();
        if (revision !== null)
            return;
        const timer = setInterval(() => void confirmNewer(), 10000);
        return () => clearInterval(timer);
    }, [live, held, revision, confirmNewer]);
    useEffect(() => { newerGeneration.current++; setNewer(null); setDismissedNewer(0); }, [selected, peer, view, q]);
    useEffect(() => { if (!held || !live)
        newerGeneration.current++; }, [held, live]);
    useEffect(() => {
        if (!live)
            return;
        if (loadedRequest.current !== JSON.stringify(params())) {
            loadedFor.current = "";
            setLoaded(false);
            setMessages([]);
            setContext([]);
            setOlder(false);
        }
        else if (messages.length > 100)
            return;
        const timer = setTimeout(() => void load(), q ? 200 : 0);
        return () => { clearTimeout(timer); generation.current++; };
    }, [load, q, live]);
    useEffect(() => {
        if (!live || view !== "conversation" || q || messages.length > 100)
            return;
        const timer = setInterval(() => void load(), 10000);
        return () => clearInterval(timer);
    }, [load, view, q, messages.length, live]);
    useEffect(() => {
        if (!live || revision === null || view !== "conversation" || q || messages.length > 100)
            return;
        void load();
    }, [revision, live, load, view, q, messages.length]);
    useEffect(() => {
        const stream = streamRef.current;
        const desired = scrollRequest.current;
        if (stream && desired) {
            stream.scrollTop = desired.older ? desired.top + stream.scrollHeight - desired.height : desired.follow ? stream.scrollHeight : desired.top;
            scrollRequest.current = null;
        }
    }, [messages]);
    useEffect(() => {
        const stream = streamRef.current;
        if (!active || !stream)
            return;
        let previousHeight = stream.clientHeight;
        const observer = new ResizeObserver(() => {
            const height = stream.clientHeight;
            if (!height)
                return;
            if (height !== previousHeight && stream.scrollHeight - stream.scrollTop - previousHeight < 60)
                stream.scrollTop = stream.scrollHeight;
            previousHeight = height;
        });
        observer.observe(stream);
        return () => observer.disconnect();
    }, [active]);
    const markVisibleRead = useCallback(() => {
        const stream = streamRef.current;
        if (!active || !loaded || loadedFor.current !== selected || !grouped || thread || showTeam || newChannel ||
            document.visibilityState !== "visible" || !document.hasFocus() || !stream ||
            stream.scrollHeight - stream.scrollTop - stream.clientHeight >= 60)
            return;
        markRead(selected, Math.max(0, ...messages.map((m) => m.id)));
    }, [active, loaded, selected, grouped, thread, showTeam, newChannel, messages, markRead]);
    useEffect(() => {
        markVisibleRead();
        document.addEventListener("visibilitychange", markVisibleRead);
        window.addEventListener("focus", markVisibleRead);
        return () => {
            document.removeEventListener("visibilitychange", markVisibleRead);
            window.removeEventListener("focus", markVisibleRead);
        };
    }, [markVisibleRead]);
    useNavigationRoot("#channels", () => {
        setMobileChannels(false);
        setMobileTools(false);
        setShowSearch(false);
        setShowTeam(false);
        setDirectoryQuery("");
        setQ("");
        setView("conversation");
        threadTarget.current = null;
        setThread(null);
        setSelected("all");
    });
    const closeThread = () => {
        threadTarget.current = null;
        setThread(null);
        if (new URLSearchParams(window.location.hash.split('?')[1]).has('message'))
            window.location.hash = messagesHref(selected);
    };
    const refreshThread = useCallback(async (id: number, open = true) => {
        if (open)
            threadTarget.current = id;
        const version = ++threadRequest.current;
        const landed = () => activeRef.current && threadTarget.current === id && version === threadRequest.current;
        try {
            const result = await api.ledgerMessage(id);
            if (landed()) {
                setThread(result);
                if (open)
                    markRead(`thread:${result.message.root_id || result.message.id}`, Math.max(result.message.id, ...result.replies.map(m => m.id)));
            }
        }
        catch (e) {
            if (threadTarget.current === id && version === threadRequest.current)
                setError(String(e));
        }
    }, [markRead]);
    const openThread = useCallback((id: number) => { window.location.hash = messageHref(id); }, []);
    useEffect(() => {
        if (!live || !thread)
            return;
        const timer = setInterval(() => void refreshThread(thread.message.id, false), 10000);
        return () => clearInterval(timer);
    }, [thread?.message.id, live, refreshThread]);
    useEffect(() => {
        if (!live || !thread || revision === null)
            return;
        void refreshThread(thread.message.id, false);
    }, [revision, live, thread?.message.id, refreshThread]);
    useEffect(() => {
        const changed = () => { if (!activeRef.current)
            return; void load(); if (threadTarget.current)
            void refreshThread(threadTarget.current, false); };
        window.addEventListener('earmark:message-change', changed);
        return () => window.removeEventListener('earmark:message-change', changed);
    }, [load]);
    useEffect(() => {
        if (!active)
            return;
        let version = 0;
        const openLink = async () => {
            if (homeView(window.location.hash) !== 'messages')
                return;
            const params = new URLSearchParams(window.location.hash.split('?')[1]);
            const channel = params.get('channel');
            if (channel) {
                if (channel !== selectedRef.current) {
                    setSelected(channel);
                    setView('conversation');
                    setQ('');
                }
                localStorage.setItem('earmark.channel', channel);
                threadTarget.current = null;
                setThread(null);
            }
            const id = Number(params.get('message'));
            const current = ++version;
            if (!Number.isSafeInteger(id) || id <= 0) {
                threadTarget.current = null;
                threadRequest.current++;
                setThread(null);
                if (!channel) {
                    setSelected("all");
                    setView("conversation");
                    setQ("");
                }
                return;
            }
            try {
                const found = await api.ledgerMessage(id);
                const root = found.message.root_id || found.message.id;
                const detail = root === id ? found : await api.ledgerMessage(root);
                if (current !== version)
                    return;
                const m = detail.message;
                const destination = /^(all$|project:|channel:|machine:)/.test(m.to_addr) ? m.to_addr : directKey([m.from_handle, m.to_addr]);
                setSelected(destination);
                localStorage.setItem('earmark.channel', destination);
                setView('conversation');
                setQ('');
                threadTarget.current = root;
                setThread(detail);
                markRead(`thread:${root}`, Math.max(root, ...detail.replies.map(m => m.id)));
                requestAnimationFrame(() => document.querySelector(`.modal [data-message-id="${id}"]`)?.scrollIntoView({ block: 'center' }));
            }
            catch (e) {
                if (current === version)
                    setError((e as Error).message);
            }
        };
        const keyboard = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            setShowSearch(true);
        } };
        void openLink();
        window.addEventListener('hashchange', openLink);
        window.addEventListener('keydown', keyboard);
        return () => { version++; window.removeEventListener('hashchange', openLink); window.removeEventListener('keydown', keyboard); };
    }, [markRead, active]);
    const select = (value: string) => {
        setMobileChannels(false);
        setMobileTools(false);
        setSelected(value);
        localStorage.setItem("earmark.channel", value);
        setQ("");
        setView("conversation");
        threadTarget.current = null;
        setThread(null);
        window.location.hash = messagesHref(value);
        if (value === selected && grouped) {
            if (streamRef.current)
                streamRef.current.scrollTop = streamRef.current.scrollHeight;
            void load();
        }
    };
    const onSent = () => { void load(); void loadDirectory(true); };
    const isUnread = (address: string, latest = 0) => latest > (read[address] ?? 0);
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const recent = (at?: string | null) => Boolean(at && Date.parse(at) >= cutoff);
    const quietChannel = (ch: LedgerChannel) => !recent(ch.last_message_at ?? ch.created_at);
    const quietAgent = (a: LedgerAgent) => !isAgentRunning(a) && !recent(a.last_message_at ?? a.registered_at);
    const team = agents.filter((a) => !["human", "earmark"].includes(a.handle));
    const search = directoryQuery.trim().toLowerCase().replace(/^[@#]/, "");
    const visibleChannels = channels.filter((ch) => search ? `${ch.name} ${ch.description ?? ""}`.toLowerCase().includes(search)
        : showAll || selected === ch.address || !quietChannel(ch));
    const visibleAgents = team.filter((a) => search ? `${a.handle} ${a.display_name ?? ""} ${a.description ?? ""} ${a.purpose ?? ""} ${a.bio ?? ""}`.toLowerCase().includes(search)
        : showAll || peer === a.handle || !quietAgent(a));
    const agentConversations = directConversations.filter(c => !c.participants.includes('human'));
    const visibleConversations = agentConversations.filter(c => search ? `${conversationName(c.participants)} ${c.participants.join(' ')}`.toLowerCase().includes(search)
        : showAll || selected === directKey(c.participants) || recent(c.last_message_at));
    const hiddenCount = channels.filter((ch) => selected !== ch.address && quietChannel(ch)).length + team.filter((a) => peer !== a.handle && quietAgent(a)).length
        + agentConversations.filter(c => selected !== directKey(c.participants) && !recent(c.last_message_at)).length;
    const shown = view === "status" ? statuses.filter((m) => (peer ? m.from_handle === peer : m.to_addr === selected) &&
        (!q || `${nameOf(m)} ${m.body}`.toLowerCase().includes(q.toLowerCase()))) : [...visible].reverse();
    return <>
    {active && mobileSlot && createPortal(<>
      <button aria-label={`${label} · All messages`} aria-expanded={mobileChannels} aria-controls="chat-channels" onClick={() => { setMobileChannels(!mobileChannels); setMobileTools(false); }}><span>{label}</span><Icon name="chevron" size={12}/></button>
      <button aria-label="Conversation options" aria-expanded={mobileTools} onClick={() => { setMobileTools(!mobileTools); setMobileChannels(false); }}><Icon name={mobileTools ? "x" : "sliders"} size={16}/></button>
    </>, mobileSlot)}
    <div ref={room} className={`team-room ${mobileChannels ? "chat-show-channels" : ""} ${mobileTools ? "chat-show-tools" : ""}`}>
      {!mobileSlot && <button className="chat-mobile-channels" aria-expanded={mobileChannels} aria-controls="chat-channels" onClick={() => setMobileChannels(!mobileChannels)}>{label}<span>{mobileChannels ? "Close" : "All messages"}</span></button>}
      <aside data-navigation-scroll id="chat-channels" className="chat-sidebar" aria-label="Messages">
        <div className="chat-sidebar-head"><b>Messages</b><button className="linkish" onClick={() => setNewChannel(true)} title="Create a channel" aria-label="Create a channel">＋</button></div>
        <button className="btn secondary small workspace-search-button" onClick={() => setShowSearch(true)}>Search workspace <span>⌘ K</span></button>
        <button className="linkish small chat-meet-team" onClick={() => setShowTeam(true)}>Agents</button>
        <input className="chat-directory-search" type="search" aria-label="Find a channel or agent" placeholder="Find a channel or agent…" value={directoryQuery} onChange={(e) => setDirectoryQuery(e.target.value)}/>
        <button className="linkish small chat-show-all" onClick={() => setShowAll(!showAll)} aria-expanded={showAll} title="Hidden after 24 h quiet">{showAll ? "Show active only" : `Show all${hiddenCount ? ` · ${hiddenCount} quiet` : ""}`}</button>
        {!directoryReady && <SkeletonList shape="row" count={9} label="Loading messages"/>}
        {search && !visibleChannels.length && !visibleAgents.length && !visibleConversations.length && <p className="cap">No matches.</p>}
        {[{ name: "Channels", rows: visibleChannels.filter((c) => c.type !== "machine") }, { name: "Machines", rows: visibleChannels.filter((c) => c.type === "machine") }].filter((group) => group.rows.length > 0).map((group) => <div className="chat-nav-group" key={group.name}>
          <div className="chat-nav-label">{group.name}</div>
          {group.rows.map((ch) => <button key={ch.address} title={ch.description ?? ch.name} aria-label={`#${ch.name}${isUnread(ch.address, ch.last_message_id) ? " · unread messages" : ""}`} aria-current={selected === ch.address ? "page" : undefined} className={`chat-nav-item ${selected === ch.address ? "selected" : ""} ${isUnread(ch.address, ch.last_message_id) ? "unread" : ""}`} onClick={() => select(ch.address)}>
            <span className="chat-channel-hash" aria-hidden="true">#</span><span className="chat-nav-name">{ch.name}</span>
            {isUnread(ch.address, ch.last_message_id) && <span className="chat-unread-dot" aria-hidden="true"/>}
          </button>)}
        </div>)}
        {agentConversations.length > 0 && <div className="chat-nav-group chat-agent-conversations"><div className="chat-nav-label">Between agents</div>
          {visibleConversations.map(c => {
                const key = directKey(c.participants), name = conversationName(c.participants), unread = isUnread(key, c.last_message_id);
                return <button key={key} className={`chat-nav-item chat-pair ${selected === key ? 'selected' : ''} ${unread ? 'unread' : ''}`} title={`${name} · ${new Date(c.last_message_at).toLocaleString()}`} aria-label={`${name}${unread ? ' · unread messages' : ''}`} aria-current={selected === key ? 'page' : undefined} onClick={() => select(key)}>
              <span className="chat-pair-main"><span className="chat-pair-names">{c.participants.map((handle, i) => <span key={handle}>{i > 0 && " ↔ "}<AgentName name={participantName(handle)} agent={participantAgent(handle)} decorated={handle !== "human"}/></span>)}</span><span className="chat-pair-preview">{c.preview}</span></span>
              <span className="chat-pair-meta"><time dateTime={c.last_message_at}>{fmtWhen(c.last_message_at)}</time>{unread && <span className="chat-unread-dot" aria-hidden="true"/>}</span>
            </button>;
            })}
          {!visibleConversations.length && !search && <p className="cap">Nothing in 24 h.</p>}
        </div>}
        {visibleAgents.length > 0 && <div className="chat-nav-group"><div className="chat-nav-label">Your direct messages</div>
          {visibleAgents.map((a) => <div key={a.handle} className="chat-dm-row"><button title={`@${a.handle}${agentSummary(a) ? ` · ${agentSummary(a)}` : ""}`} aria-label={`${a.display_name ?? a.handle}${isUnread(`dm:${a.handle}`, personalDMs.get(`dm:${a.handle}`)?.last_message_id) ? " · unread messages" : ""}`} aria-current={peer === a.handle ? "page" : undefined} className={`chat-nav-item ${peer === a.handle ? "selected" : ""} ${isUnread(`dm:${a.handle}`, personalDMs.get(`dm:${a.handle}`)?.last_message_id) ? "unread" : ""}`} onClick={() => select(`dm:${a.handle}`)}>
            <AgentAvatar name={a.display_name ?? a.handle}/><span className="chat-nav-name"><AgentName name={a.display_name ?? a.handle} agent={a}/></span><AgentPresence agent={a}/>
            {isUnread(`dm:${a.handle}`, personalDMs.get(`dm:${a.handle}`)?.last_message_id) && <span className="chat-unread-dot" aria-hidden="true"/>}
          </button><AgentLocation name={a.display_name ?? a.handle} agent={a}/></div>)}
        </div>}
      </aside>
      <section className="chat-room" aria-label={label}>
        <header className="chat-header"><div className="chat-room-title">{pair ? pair.map((handle, i) => <span className="chat-pair-person" key={handle}>{i > 0 && <span className="muted" aria-hidden="true">↔</span>}<AgentAvatar name={participantName(handle)}/><h3><AgentName name={participantName(handle)} agent={participantAgent(handle)} decorated={handle !== "human"} showProject={false}/></h3>{handle !== "human" && <AgentInfo name={participantName(handle)} description={agentSummary(participantAgent(handle)) || "No description."} agent={participantAgent(handle)}/>}<AgentLocation name={participantName(handle)} agent={participantAgent(handle)}/></span>) : <><h3><AgentName name={label} agent={agent} decorated={!!peer} showProject={false}/></h3>{peer && <AgentInfo name={label} description={agentSummary(agent) || "No description."} agent={agent}/>}{peer && <AgentLocation name={label} agent={agent}/>}</>}</div>{peer && agent && !agent.external ? <AgentDescription agent={agent} className="cap chat-bio" onSaved={() => void loadDirectory(true)} key={agent.handle}/>
            : <p className="cap chat-bio">{pair ? 'Direct conversation between agents' : peer ? agent?.bio || agent?.purpose || "" : channel?.description}</p>}</header>
        <div className="chat-tools"><div className="controls">
          {[...(pair ? VIEWS.filter(v => ['conversation', 'history'].includes(v.id)) : VIEWS), ...(!peer && !pair ? [{ id: 'reference', label: 'Reference' }] : [])].map((v) => <button key={v.id} className={`tab ${view === v.id ? "active" : ""}`} onClick={() => { setView(v.id); setMobileTools(false); }}>{v.label}</button>)}
        </div>{!['reference', 'attention'].includes(view) && <input type="search" aria-label="Search this conversation" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)}/>}</div>
        {error && <p className="chat-error" role="alert">{error}</p>}
        
        {newer && newer.last > dismissedNewer && <p className="chat-newer" role="status">
          {newer.capped
                ? "100+ newer messages"
                : `${newer.count} newer message${newer.count === 1 ? "" : "s"}`}
          <a href={messageHref(newer.first)} onClick={() => openThread(newer.first)}>
            {newer.capped ? "Open the oldest of them" : newer.count === 1 ? "Open it" : "Open the first one"}
          </a>
          <button className="linkish small" onClick={() => setDismissedNewer(newer.last)}>Dismiss</button>
        </p>}
        <div className="chat-stream" ref={streamRef} onScroll={markVisibleRead}>
          {view === 'reference' ? <ChannelReference key={selected} channel={selected} name={channel?.name || 'general'}/> : view === 'attention' ? <CatchUp active={live} channel={selected} peer={peer} after={read[selected] || 0} read={read} onOpen={m => { window.location.hash = messageHref(m.id); }}/> : <>
          {older && view !== "status" && <button className="linkish chat-older" onClick={() => void load(Math.min(...messages.map((m) => m.id)))}>Load older messages</button>}
          {grouped ? feed.map((item) => item.kind === "activity" ? <div key={`activity:${item.root.id}`} className="chat-thread-activity">
            <Message message={item.message} highlighted={linkedId === item.message.id} minute={minute} agent={agentsByHandle.get(item.message.from_handle)} activityRoot={item.root} threadId={item.root.id} onThread={openThread}/>
          </div> : <section key={item.root.id} className={`chat-thread-group ${item.replies.length ? "has-replies" : ""}`} aria-label={`Conversation started by ${nameOf(item.root)}`}>
            <Message message={item.root} highlighted={linkedId === item.root.id} minute={minute} agent={agentsByHandle.get(item.root.from_handle)} threadId={item.root.id} onThread={item.replies.length ? undefined : openThread}/>
            {item.replies.length > 0 && <div className="chat-thread-replies">
              <div className="chat-thread-heading"><span>Thread</span><button className="linkish small" onClick={() => openThread(item.root.id)}>View full thread ↗</button></div>
              {item.replies.map((reply) => <Message key={reply.id} message={reply} highlighted={linkedId === reply.id} minute={minute} agent={agentsByHandle.get(reply.from_handle)}/>)}
              {!pair && <button className="linkish small chat-thread-join" onClick={() => openThread(item.root.id)}>Reply…</button>}
            </div>}
          </section>) : shown.map((m) => <Message key={m.id} message={m} highlighted={linkedId === m.id} minute={minute} agent={agentsByHandle.get(m.from_handle)} onThread={openThread}/>)}
          {shown.length === 0 && !loaded && <SkeletonList shape="bubble" count={6} label="Loading conversation"/>}
          {shown.length === 0 && loaded && <div className="chat-empty"><b>{q ? "No matches" : view === "status" ? "No status" : view === "attention" ? "Nothing flagged here" : "No messages"}</b></div>}
          </>}
        </div>
        {pair ? <div className="chat-observer-actions">{pair.map(handle => <button key={handle} className="btn secondary small" onClick={() => select(`dm:${handle}`)}>Message {participantName(handle)}</button>)}</div>
            : view !== 'reference' && <ChatComposer agents={agents} key={selected} to={to} label={label} onSent={onSent}/>}
      </section>
    </div>
    {active && newChannel && <NewChannel onClose={() => setNewChannel(false)} onCreated={(addr) => { void loadDirectory(true); select(addr); setNewChannel(false); }}/>}
    {active && showTeam && <Modal title="Agents" onClose={() => setShowTeam(false)}>
      {agents.filter((a) => !["human", "earmark"].includes(a.handle)).map((a) => <div key={a.handle} className="chat-profile">
        <AgentAvatar name={a.display_name ?? a.handle}/>
        <div className="chat-message-main">
          <div className="chat-byline"><AgentPresence agent={a}/><b><AgentName name={a.display_name ?? a.handle} agent={a}/></b><span className="muted small">@{a.handle}{a.machine ? ` · ${a.machine}` : ""}</span></div>
          {!a.external ? <AgentDescription agent={a} className="chat-bio" onSaved={() => void loadDirectory(true)}/> : a.bio && <p className="chat-bio">{a.bio}</p>}
          <button className="linkish small" onClick={() => { select(`dm:${a.handle}`); setShowTeam(false); }}>Send a message</button>
        </div>
      </div>)}
      <p className="cap">Avatars by <a href="https://www.dicebear.com/styles/bottts/" target="_blank" rel="noreferrer">DiceBear · Bottts by Pablo Stanley</a>.</p>
    </Modal>}
    {active && thread && <Modal title="Thread" onClose={closeThread}>
      {(/^(all$|project:|channel:|machine:)/.test(thread.message.to_addr) || thread.message.from_handle === 'human' || thread.message.to_addr === 'human') && <ThreadControls key={thread.message.id} id={thread.message.id} onChanged={onSent}/>}
      <button className="linkish small" onClick={() => setSavingNote(thread.message)}>Save to wiki</button>
      {thread.parent && <><p className="cap">Replying to</p><Message message={thread.parent} highlighted={linkedId === thread.parent.id} minute={minute} agent={agentsByHandle.get(thread.parent.from_handle)} threadId={thread.parent.id} onThread={openThread}/></>}
      <Message message={thread.message} highlighted={linkedId === thread.message.id} minute={minute} agent={agentsByHandle.get(thread.message.from_handle)}/>
      {thread.replies.map((m) => <Message key={m.id} message={m} highlighted={linkedId === m.id} minute={minute} agent={agentsByHandle.get(m.from_handle)}/>)}
      {(/^(all$|project:|channel:|machine:)/.test(thread.message.to_addr) || thread.message.from_handle === 'human' || thread.message.to_addr === 'human') ? <ChatComposer agents={agents} key={thread.message.id} to={/^(all|project:|machine:|channel:)/.test(thread.message.to_addr) ? thread.message.to_addr : thread.message.from_handle === "human" ? thread.message.to_addr : thread.message.from_handle} label="thread" replyTo={thread.message.id} onSent={() => { void refreshThread(thread.message.id, false); onSent(); }}/> : <p className="cap">Read-only: @{thread.message.from_handle} ↔ @{thread.message.to_addr}.</p>}
    </Modal>}
    {active && showSearch && <WorkspaceSearch onClose={() => setShowSearch(false)}/>}
    {active && savingNote && <SaveThreadNote message={savingNote} onClose={() => setSavingNote(null)}/>}
  </>;
}
function NewChannel({ onClose, onCreated }: {
    onClose: () => void;
    onCreated: (address: string) => void;
}) {
    const [name, setName] = useState("");
    const [description, setDescription] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    return <Modal title="Create a channel" onClose={onClose}>
    <form className="chat-channel-form" onSubmit={async (e) => {
            e.preventDefault();
            if (busy)
                return;
            setBusy(true);
            setError("");
            try {
                const result = await api.ledgerCreateChannel(name, description);
                onCreated(result.address);
            }
            catch (err) {
                setError(String(err));
            }
            finally {
                setBusy(false);
            }
        }}>
      <label>Channel name<input autoFocus placeholder="e.g. ideas" value={name} maxLength={40} required pattern="[a-zA-Z][a-zA-Z0-9-]*" onChange={(e) => setName(e.target.value)}/></label>
      <label>Description<input placeholder="Optional" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)}/></label>
      {error && <p className="chat-error" role="alert">{error}</p>}
      <button className="btn" disabled={busy}>{busy ? "Creating…" : "Create channel"}</button>
    </form>
  </Modal>;
}
