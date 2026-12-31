import AgentName from "../components/AgentName";
import { useNavigationRoot } from "../navigation";
import AgentChatView, { type SwitchDraft } from "./AgentChat";
import { createPortal } from "react-dom";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import Modal from "../components/Modal";
import useWorkspaceViewport from "../components/useWorkspaceViewport";
import usePageVisible from "../components/usePageVisible";
import { useLedgerRevision } from "../live";
import { api, DIRECTORY_COMPLETE, type LedgerAgent, type OwnerGuest } from "../api";
import { guestAgent } from "../guestAgent";
import AgentAvatar from "../components/AgentAvatar";
import AgentHoverCard, { agentAbout } from "../components/AgentHoverCard";
import ProviderMark from "../components/ProviderMark";
import { headerModelLabel, modelSummary } from "../agentModel";
import AgentInfo from "../components/AgentInfo";
import ChatMessageSearch from "../components/ChatMessageSearch";
import AgentPresence, { agentRowNote, isAgentRunning, usePresenceClock } from "../components/AgentPresence";
import NudgeButton, { canNudge } from "../components/NudgeButton";
import usePhoneWidth from "../components/usePhoneWidth";
import Icon from "../components/Icon";
import { chatColumnSkeleton, chatRows, SKELETON_ARIA } from "../bootSkeleton";
import { lastKnownJson } from "../lastKnown";
import { homeView, chatHref, residentHandle, normalizeHash } from "../homeRoute";
import { savedTerminalTabs, saveTerminalTabs } from "../terminalTabs";
import { residentEntry, chatSidebar, nodeUnread, pinnedAgents, type AgentNode } from "../chatTree";
import useChatUnread from "../components/useChatUnread";
import useChatPreload from "../components/useChatPreload";
import { warmCandidates } from "../chatPreload";
import ChatStatusPanelView from "../components/ChatStatusPanel";
import LinkPanel from "../components/LinkPanel";
import { OPEN_LINK_PANEL, panelLink, type PanelLink } from "../linkPanel";
const AgentChat = memo(AgentChatView);
const ChatStatusPanel = memo(ChatStatusPanelView);
import { preloadNotes } from "../notesRead";
import { noteWriter, pinWriter, readStillCurrent } from "../pinWriter";
import { coalescer } from "../coalesce";
import { launchAlias, showChatAgent } from "../chatVisibility";
import { clipSelectionTo } from "../chatCopy";
import "./terminals.css";
import "./guest-chat.css";
const agentName = (agent: LedgerAgent) => agent.display_name || agent.handle;
const privateLabel = (agent: LedgerAgent) => agent.machine ? `Private · ${agent.machine}` : "Private";
const KEEP_MOUNTED = 6;
const keepRecent = (opened: string[], current: string) => {
    const [first, ...rest] = opened.length ? opened : [current];
    const recent = first === current ? rest : [...rest.filter(h => h !== current), current];
    return [first, ...recent.slice(Math.max(0, recent.length - (KEEP_MOUNTED - 1)))];
};
const MAX_NOTE = 120;
export default function ChatWorkspace({ visible, mobileSlot }: {
    visible: boolean;
    mobileSlot: HTMLElement | null;
}) {
    const switchDrafts = useRef(new Map<string, SwitchDraft>());
    const [pickerOpen, setPickerOpen] = useState(false);
    const workspace = useWorkspaceViewport<HTMLElement>(visible);
    const [agents, setAgents] = useState<LedgerAgent[]>([]), [loaded, setLoaded] = useState(false), [error, setError] = useState("");
    const [tabs, setTabs] = useState(savedTerminalTabs), [query, setQuery] = useState("");
    const [pins, setPins] = useState<string[]>([]);
    const pinsRef = useRef<string[]>([]);
    const [pinsLoaded, setPinsLoaded] = useState(false);
    const [pinsFailed, setPinsFailed] = useState(false);
    const [pinsRead, setPinsRead] = useState(0);
    const pinsCsrf = useRef<string | null>(null);
    const [writer] = useState(() => pinWriter({
        send: async (next) => { const r = await api.setAgentPins(next, pinsCsrf.current); pinsCsrf.current = r.csrf_token ?? pinsCsrf.current; return r.pins; },
        show: next => { pinsRef.current = next; setPins(next); },
        fail: e => setError(`Pin not saved: ${(e as Error).message}`),
    }));
    const [notes, setNotes] = useState<Record<string, string>>({});
    const [pinnedBy, setPinnedBy] = useState<Record<string, string>>({});
    const [notesWriter] = useState(() => noteWriter({
        send: async (handle, note) => { const r = await api.setAgentNote(handle, note, pinsCsrf.current); pinsCsrf.current = r.csrf_token ?? pinsCsrf.current; return r.notes; },
        show: setNotes,
        fail: e => setError(`Note not saved: ${(e as Error).message}`),
    }));
    const [noteEdit, setNoteEdit] = useState<{
        handle: string;
        text: string;
    } | null>(null);
    const noteCancelled = useRef(false);
    const saveNote = (handle: string, text: string) => {
        const note = text.replace(/\s+/g, " ").trim();
        setNoteEdit(null);
        if (note !== (notes[handle] ?? ""))
            notesWriter.set(handle, note);
    };
    useEffect(() => {
        if (!visible)
            return;
        let gone = false;
        const started = writer.version, notesStarted = notesWriter.version;
        api.agentPins().then(r => {
            if (gone)
                return;
            pinsCsrf.current = r.csrf_token;
            setPinnedBy(r.pinned_by ?? {});
            if (readStillCurrent(notesWriter, notesStarted)) {
                notesWriter.confirm(r.notes ?? {});
                setNotes(r.notes ?? {});
            }
            if (!readStillCurrent(writer, started)) {
                setTimeout(() => setPinsRead(n => n + 1), 300);
                return;
            }
            writer.confirm(r.pins);
            pinsRef.current = r.pins;
            setPins(r.pins);
            setPinsLoaded(true);
        }).catch(e => {
            if (gone)
                return;
            console.info(`earmark chat: pins read failed (${(e as Error)?.message ?? e}); the agent list draws without Pinned`);
            setPinsFailed(true);
        });
        return () => { gone = true; };
    }, [visible, writer, notesWriter, pinsRead]);
    const [ownerGuests, setOwnerGuests] = useState<OwnerGuest[]>([]), [guestsLoaded, setGuestsLoaded] = useState(false);
    useEffect(() => {
        if (!visible)
            return;
        const controller = new AbortController();
        api.ownerGuests(controller.signal).then(r => {
            const next = Array.isArray(r?.guests) ? r.guests : [];
            setOwnerGuests(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
            setGuestsLoaded(true);
        }, e => { if (!controller.signal.aborted) {
            console.info(`earmark chat: guest list read failed (${(e as Error)?.message ?? e}); the agent list draws without guests`);
            setGuestsLoaded(true);
        } });
        return () => controller.abort();
    }, [visible, pinsRead]);
    const guests = useMemo(() => ownerGuests.map(guestAgent), [ownerGuests]);
    useEffect(() => {
        if (!visible)
            return;
        const timer = setInterval(() => setPinsRead(n => n + 1), 30000);
        return () => clearInterval(timer);
    }, [visible]);
    const togglePin = (handle: string) => {
        if (!pinsLoaded)
            return;
        const now = pinsRef.current;
        writer.set(now.includes(handle) ? now.filter(h => h !== handle) : [...now, handle]);
    };
    const [collapsed, setCollapsed] = useState<Set<string>>(() => { try {
        return new Set(JSON.parse(localStorage.getItem("earmark.chat.collapsed") || "[]"));
    }
    catch {
        return new Set();
    } });
    const toggle = (handle: string) => setCollapsed(old => { const next = new Set(old); if (!next.delete(handle))
        next.add(handle); try {
        localStorage.setItem("earmark.chat.collapsed", JSON.stringify([...next]));
    }
    catch { } return next; });
    const panelQuery = "(max-width: 900px), (max-width: 1199px) and (pointer: coarse)";
    const [statusOpen, setStatusOpen] = useState(() => typeof window.matchMedia !== "function" || !window.matchMedia(panelQuery).matches);
    const [narrow, setNarrow] = useState(() => typeof window.matchMedia === "function" && window.matchMedia(panelQuery).matches);
    useEffect(() => {
        if (typeof window.matchMedia !== "function")
            return;
        const media = window.matchMedia(panelQuery), change = () => { setNarrow(media.matches); if (media.matches)
            setStatusOpen(false); };
        media.addEventListener("change", change);
        return () => media.removeEventListener("change", change);
    }, []);
    const [link, setLink] = useState<PanelLink | null>(null);
    const [railChosen, setRailChosen] = useState(() => { try {
        return localStorage.getItem("earmark.chat.agentsRail") === "true";
    }
    catch {
        return false;
    } });
    const [linkRailOpen, setLinkRailOpen] = useState(false);
    const showLink = !!link && !narrow;
    const rail = !narrow && (showLink ? !linkRailOpen : railChosen);
    const toggleRail = () => {
        if (showLink) {
            setLinkRailOpen(!linkRailOpen);
            return;
        }
        const next = !railChosen;
        setRailChosen(next);
        try {
            localStorage.setItem("earmark.chat.agentsRail", String(next));
        }
        catch { }
    };
    useEffect(() => {
        if (!visible || narrow)
            return;
        const opened = (event: Event) => {
            const next = panelLink(String((event as CustomEvent).detail ?? ""), window.location);
            if (next) {
                setLink(next);
                setLinkRailOpen(false);
            }
        };
        window.addEventListener(OPEN_LINK_PANEL, opened);
        return () => window.removeEventListener(OPEN_LINK_PANEL, opened);
    }, [visible, narrow]);
    const closeLink = useCallback(() => setLink(null), []);
    const [sidebarWidth, setSidebarWidth] = useState(() => { try {
        const w = Number(localStorage.getItem("earmark.chat.sidebarWidth"));
        return w >= 220 && w <= 440 ? w : 360;
    }
    catch {
        return 360;
    } });
    const resizeSidebar = (event: React.PointerEvent<HTMLDivElement>) => {
        event.preventDefault();
        const start = event.clientX, from = sidebarWidth, handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        let width = from;
        const move = (e: PointerEvent) => { width = Math.max(220, Math.min(440, from + e.clientX - start)); setSidebarWidth(width); };
        const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); try {
            localStorage.setItem("earmark.chat.sidebarWidth", String(width));
        }
        catch { } };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", up);
    };
    const nudgeSidebar = (event: React.KeyboardEvent<HTMLDivElement>) => {
        const step = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
        if (!step)
            return;
        event.preventDefault();
        const width = Math.max(220, Math.min(440, sidebarWidth + step));
        setSidebarWidth(width);
        try {
            localStorage.setItem("earmark.chat.sidebarWidth", String(width));
        }
        catch { }
    };
    const tabsRef = useRef(tabs);
    const changeTabs = (change: (old: typeof tabs) => typeof tabs) => {
        const next = change(tabsRef.current);
        tabsRef.current = next;
        setTabs(next);
    };
    const { opened, selected: savedSelection } = tabs;
    const residentLink = window.location.hash.split("?")[0].toLowerCase() === "#resident";
    const selected = residentLink ? residentHandle() || null : savedSelection;
    const mountOrder = useRef<string[]>([]);
    const chatColumn = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!visible)
            return;
        const onCopy = () => {
            const column = chatColumn.current, selection = document.getSelection();
            if (!column || !selection)
                return;
            const anchor = selection.anchorNode, element = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
            const feed = element?.closest(".agent-chat-feed");
            clipSelectionTo(feed && column.contains(feed) ? feed : column, selection);
        };
        document.addEventListener("copy", onCopy, true);
        return () => document.removeEventListener("copy", onCopy, true);
    }, [visible]);
    mountOrder.current = [...mountOrder.current.filter(h => opened.includes(h)), ...opened.filter(h => !mountOrder.current.includes(h))];
    useNavigationRoot("#chats", () => { setQuery(""); setPickerOpen(false); });
    useEffect(() => { saveTerminalTabs(tabs); }, [tabs]);
    const live = usePageVisible(visible);
    const phone = usePhoneWidth();
    const [switchSlot, setSwitchSlot] = useState<HTMLSpanElement | null>(null);
    useEffect(() => {
        if (!live)
            return;
        const idle = (globalThis as {
            requestIdleCallback?: (cb: () => void, o?: {
                timeout: number;
            }) => number;
        }).requestIdleCallback;
        const cancelIdle = (globalThis as {
            cancelIdleCallback?: (id: number) => void;
        }).cancelIdleCallback;
        if (idle) {
            const id = idle(() => preloadNotes(), { timeout: 3000 });
            return () => cancelIdle?.(id);
        }
        const timer = setTimeout(() => preloadNotes(), 1500);
        return () => clearTimeout(timer);
    }, [live]);
    const revision = useLedgerRevision();
    const unread = useChatUnread(live, revision, selected);
    const directory = useRef<(() => Promise<void>) | null>(null);
    const now = usePresenceClock(live);
    useEffect(() => {
        let gone = false;
        void lastKnownJson<LedgerAgent[]>("/api/v1/ledger/agents").then(hit => { if (!gone && hit && Array.isArray(hit.data)) {
            setAgents(old => old.length ? old : hit.data);
            setLoaded(true);
        } });
        return () => { gone = true; };
    }, []);
    useEffect(() => {
        if (!live)
            return;
        let stopped = false, pending = false;
        const load = async (fresh = false) => {
            if (pending && !fresh)
                return;
            pending = true;
            try {
                const result = await api.ledgerAgents(fresh);
                if (!stopped) {
                    setAgents(result);
                    setLoaded(true);
                    setError("");
                }
            }
            catch (e) {
                if (!stopped)
                    setError(String(e));
            }
            finally {
                pending = false;
            }
        };
        const reads = coalescer(() => void load(), () => document.hasFocus() ? 5000 : 15000);
        const changed = () => void load(true), focused = () => reads.request(), complete = () => void load();
        reads.request();
        window.addEventListener("earmark:agents-changed", changed);
        window.addEventListener("focus", focused);
        window.addEventListener(DIRECTORY_COMPLETE, complete);
        directory.current = async () => reads.request();
        const timer = setInterval(reads.request, 5000);
        return () => { stopped = true; clearInterval(timer); reads.cancel(); directory.current = null; window.removeEventListener("earmark:agents-changed", changed); window.removeEventListener("focus", focused); window.removeEventListener(DIRECTORY_COMPLETE, complete); };
    }, [live]);
    useEffect(() => {
        if (!live || revision === null)
            return;
        void directory.current?.();
    }, [revision, live]);
    useEffect(() => {
        const read = () => {
            if (homeView(window.location.hash) !== "terminals")
                return;
            const handle = new URLSearchParams(normalizeHash(window.location.hash).split("?")[1]).get("agent");
            if (!handle) {
                const last = tabsRef.current.selected;
                if (last) {
                    window.location.replace(chatHref(last));
                    return;
                }
                changeTabs(old => ({ ...old, selected: null }));
            }
            if (handle)
                changeTabs(old => old.selected === handle && old.opened.includes(handle) ? old : ({ opened: keepRecent(old.opened, handle), selected: handle }));
        };
        read();
        window.addEventListener("hashchange", read);
        return () => window.removeEventListener("hashchange", read);
    }, []);
    const open = (handle: string) => { window.location.hash = chatHref(handle); changeTabs(old => ({ opened: keepRecent(old.opened, handle), selected: handle })); };
    const mainResident = loaded && guestsLoaded ? residentEntry(agents, guests, residentHandle()) : undefined;
    useEffect(() => {
        if (mainResident)
            changeTabs(old => old.opened[0] === mainResident.handle ? old : ({ opened: [mainResident.handle, ...old.opened.filter(handle => handle !== mainResident.handle)], selected: old.selected }));
    }, [mainResident?.handle]);
    const close = (handle: string) => {
        if (handle === mainResident?.handle)
            return;
        const current = tabsRef.current, remaining = current.opened.filter(item => item !== handle);
        const next = current.selected === handle ? remaining.at(-1) || null : current.selected;
        changeTabs(() => ({ opened: remaining, selected: next }));
        if (visible && current.selected === handle)
            window.location.hash = next ? chatHref(next) : "#chats";
    };
    const people = agents.filter(agent => !agent.external && !["human", "earmark"].includes(agent.handle));
    const [previous, setPrevious] = useState<string | null>(null);
    const lastSelected = useRef<string | null>(null);
    useEffect(() => {
        if (!selected)
            return;
        const last = lastSelected.current;
        lastSelected.current = selected;
        if (last && last !== selected)
            setPrevious(last);
    }, [selected]);
    const previousAgent = previous && previous !== selected ? people.find(agent => agent.handle === previous) ?? null : null;
    const backButton = previousAgent && <button type="button" className="owner-tools-button chat-previous-agent" aria-label={`Back to ${agentName(previousAgent)}`} title={`Back to ${agentName(previousAgent)}`} onClick={() => open(previousAgent.handle)}>←</button>;
    const searched = useDeferredValue(query);
    const needle = searched.trim().toLowerCase();
    const matches = (agent: LedgerAgent) => `${agentName(agent)} ${agent.handle} ${agent.launch_name || ""} ${agent.machine || ""} ${agent.purpose || ""}`.toLowerCase().includes(needle);
    const visibility = { assistant: mainResident?.handle ?? null, pins, query: searched, byHandle: new Map(people.map(agent => [agent.handle, agent])), now: Date.now() };
    const shown = people.filter(agent => showChatAgent(agent, visibility));
    const shownGuests = needle ? guests.filter(matches) : guests;
    const pinned = pinnedAgents(pins, people, mainResident?.handle ?? null, needle ? matches : null);
    const pinnedHandles = new Set(pinned.map(agent => agent.handle));
    const list = [...new Set([...shown, ...pinned])];
    const tree = chatSidebar(list, visibility.assistant, [...pinnedHandles]);
    const sidebarTree = rail ? chatSidebar(list, visibility.assistant, [...pinnedHandles], "rail") : tree;
    const flat = (nodes: AgentNode[]): LedgerAgent[] => nodes.flatMap(node => [node.agent, ...flat(node.children)]);
    const skipPreload = (handle: string) => opened.includes(handle);
    const warm = warmCandidates([[previousAgent], pinned, [tree.assistant?.agent], flat(tree.groups.flatMap(group => group.nodes))], skipPreload);
    const preload = useChatPreload(people, skipPreload, warm, live);
    const renderNode = (node: AgentNode, pick: (handle: string) => void, depth = 0, closable = false, place: string | null = null, above: string | null = null): JSX.Element => {
        const agent = node.agent, folded = !needle && collapsed.has(agent.handle), kids = node.children.length;
        const note = agentRowNote(agent);
        const subtitle = agent.external ? "External guest" : agent.incognito ? privateLabel(agent) : [agent.machine, note].filter(Boolean).join(" · ");
        const sidebar = !closable, pinnable = sidebar && !agent.incognito && !agent.external && agent.handle !== mainResident?.handle;
        const isPinned = pinnedHandles.has(agent.handle);
        const noteAllowed = pinsLoaded && !agent.incognito && !agent.external, agentNote = notes[agent.handle] ?? "";
        const startNote = (event: React.SyntheticEvent) => { event.stopPropagation(); event.preventDefault(); setNoteEdit({ handle: agent.handle, text: agentNote }); };
        const unseen = nodeUnread(node, unread, folded);
        const model = modelSummary(agent);
        const row = <div className={`chat-row-wrap${agent.handle === selected ? " selected" : ""}`} {...preload(agent)}>
        <button className="chat-row" onClick={() => sidebar && kids > 0 && !needle && agent.handle === selected ? toggle(agent.handle) : pick(agent.handle)} title={sidebar ? undefined : agentAbout(agent)} aria-label={noteAllowed || unseen ? [agentName(agent), subtitle, model.provider && model.text, noteAllowed && agentNote, unseen && `${unseen} unread`].filter(Boolean).join(", ") : undefined}>
          <span className="chat-avatar-wrap"><AgentAvatar name={agentName(agent)} picture={agent.avatar_url}/><AgentPresence agent={agent}/>{unseen > 0 && <span className="chat-unread-count" aria-hidden="true">{unseen > 99 ? "99+" : unseen}</span>}</span>
          <span className="chat-row-text"><b><AgentName name={agentName(agent)} agent={agent} showProject={false} alias={launchAlias(agent)}/></b>{(subtitle || noteAllowed) && <small><ProviderMark agent={agent}/>{subtitle}{noteAllowed && <>
            {agentNote && subtitle ? " · " : ""}
            <span className={`chat-note${agentNote ? "" : " empty"}`} role="button" tabIndex={0} title={agentNote || undefined} aria-label={agentNote ? `Edit note for ${agentName(agent)}: ${agentNote}` : `Add note for ${agentName(agent)}`} onClick={startNote} onKeyDown={event => { if (event.key === "Enter" || event.key === " ")
                    startNote(event); }}>{agentNote}</span></>}</small>}</span>
        </button>
        
        <span className="chat-chip-slot">{kids > 0 && <button type="button" className={`chat-fold chat-kids${folded ? "" : " open"}`} aria-expanded={!folded} aria-label={`${folded ? "Show" : "Hide"} ${kids} sub-agent${kids === 1 ? "" : "s"} of ${agentName(agent)}`} title={`${folded ? "Show" : "Hide"} ${kids} sub-agent${kids === 1 ? "" : "s"}`} onClick={() => toggle(agent.handle)}><span className="chat-count">+{kids}</span>
          
          {closable && <Icon name="chevron" size={12}/>}</button>}</span>
        {noteEdit?.handle === agent.handle && <input className="chat-note-input" autoFocus maxLength={MAX_NOTE} value={noteEdit.text} placeholder="Note" aria-label={`Note for ${agentName(agent)}`} onChange={event => setNoteEdit({ handle: agent.handle, text: event.target.value })} onKeyDown={event => {
                    if (event.key === "Enter")
                        event.currentTarget.blur();
                    if (event.key === "Escape") {
                        noteCancelled.current = true;
                        event.currentTarget.blur();
                    }
                }} onBlur={event => { if (noteCancelled.current) {
                noteCancelled.current = false;
                setNoteEdit(null);
            }
            else
                saveNote(agent.handle, event.target.value); }}/>}
        {sidebar && <AgentInfo agent={agent} name={agentName(agent)} description={agentAbout(agent)} note={agentNote} pinnedBy={pinnedBy[agent.handle] ? agentName(people.find(item => item.handle === pinnedBy[agent.handle]) ?? { handle: pinnedBy[agent.handle] } as LedgerAgent) : undefined}/>}
        {pinnable ? <button type="button" className={`chat-pin${isPinned ? " on" : ""}`} aria-pressed={isPinned} disabled={!pinsLoaded} aria-label={`${isPinned ? "Unpin" : "Pin"} ${agentName(agent)}`} title={isPinned ? "Unpin" : "Pin"} onClick={() => togglePin(agent.handle)}><Icon name="pin" size={13}/></button>
                : sidebar && <span className="chat-pin chat-pin-blank" aria-hidden="true"/>}
        {closable && (opened.includes(agent.handle) && agent.handle !== mainResident?.handle
                ? <button className="chat-close" aria-label={`Close ${agentName(agent)} chat`} onClick={() => close(agent.handle)}><Icon name="x" size={16}/></button>
                : <span className="chat-close chat-close-blank" aria-hidden="true"/>)}
      </div>;
        return <div key={agent.handle} className={`chat-node d${Math.min(depth, 2)}`}>
      {sidebar ? <AgentHoverCard agent={agent} name={agentName(agent)}>{row}</AgentHoverCard> : row}
      {!folded && kids > 0 && <div className="chat-children">{node.children.map((child, k) => renderNode(child, pick, depth + 1, closable, agent.machine ?? place, k ? node.children[k - 1].agent.machine ?? null : null))}</div>}
    </div>;
    };
    const renderTree = (tree: ReturnType<typeof chatSidebar>, pick: (handle: string) => void, closable = false) => <>
    
    {(tree.assistant || shownGuests.length > 0) && <div className="chat-assistant-section">
      {tree.assistant && renderNode(tree.assistant, pick, 0, closable)}
      {shownGuests.map(agent => renderNode({ agent, children: [] }, pick, 0, closable))}
    </div>}
    {tree.pinned.length > 0 && <section className="chat-pinned-section" aria-label="Pinned">
      <div className="chat-section-label"><Icon name="pin" size={12}/> Pinned</div>
      {tree.pinned.map(node => renderNode(node, pick, 0, closable, node.agent.machine ?? null))}
    </section>}
    {tree.private.length > 0 && <section className="chat-private-section" aria-label="Private chats">
      <div className="chat-section-label"><Icon name="eyeOff" size={12}/> Private</div>
      {tree.private.map(node => renderNode(node, pick, 0, closable))}
    </section>}
    {needle && tree.groups.length > 0 && <>
      <div className="chat-section-label">Agents</div>
      {tree.groups.map(group => <div key={group.device} className="chat-device-group"><div className="chat-device-label">{group.device}</div>{group.nodes.map(node => renderNode(node, pick, 0, closable, group.device))}</div>)}
    </>}
  </>;
    const listReady = loaded && (pinsLoaded || pinsFailed) && guestsLoaded;
    const skeleton = <div {...SKELETON_ARIA} aria-label="Loading agents" dangerouslySetInnerHTML={{ __html: chatRows(9) }}/>;
    const selectedAgent = residentLink ? mainResident : people.find(agent => agent.handle === selected);
    const pickedChat = residentLink ? mainResident : selectedAgent ?? guests.find(agent => agent.handle === selected);
    const panelHandle = selectedAgent?.handle ?? null, panelName = selectedAgent ? agentName(selectedAgent) : null;
    const panelAgent = useMemo(() => panelHandle && panelName !== null ? { handle: panelHandle, name: panelName } : null, [panelHandle, panelName]);
    const closeStatus = useCallback(() => setStatusOpen(false), []);
    const phoneModel = pickedChat && phone ? headerModelLabel(pickedChat) : null;
    const statusToggle = (label: boolean) => <button type="button" className="owner-tools-button chat-status-toggle" aria-expanded={statusOpen && !showLink} aria-controls="chat-status-panel" aria-label="For you sidebar" title="For you" onClick={() => { if (showLink) {
        setLink(null);
        setStatusOpen(true);
    }
    else
        setStatusOpen(!statusOpen); }}><Icon name="panel-right" size={16}/>{label && <span>For you</span>}</button>;
    return <main className={`terminal-workspace chat-workspace${statusOpen && !narrow && !showLink ? " with-chat-status" : ""}${showLink ? " with-link-panel" : ""}${rail ? " agents-rail" : ""}`} hidden={!visible} ref={workspace} style={{ "--chat-sidebar": `${sidebarWidth}px` } as React.CSSProperties}>
    {visible && mobileSlot && createPortal(<><button aria-label="Choose an agent" onClick={() => setPickerOpen(true)}>{pickedChat && <span className="chat-avatar-wrap"><AgentAvatar name={agentName(pickedChat)} picture={pickedChat.avatar_url}/>{phone && <AgentPresence agent={pickedChat}/>}</span>}<span>{pickedChat ? <AgentName name={agentName(pickedChat)} agent={pickedChat} showProject={false}/> : "Agents"}</span><Icon name="chevron" size={12}/></button>{pickedChat && phone && <span className="workspace-agent-live">{canNudge(pickedChat, pickedChat.handle === residentHandle(), isAgentRunning(pickedChat)) && <NudgeButton handle={pickedChat.handle} name={agentName(pickedChat)}/>}<span className="model-switch-slot" ref={setSwitchSlot}/>{phoneModel && <span className="workspace-agent-model" title={phoneModel.title} aria-label={phoneModel.title}>{phoneModel.text}</span>}</span>}{pickedChat && <AgentInfo name={agentName(pickedChat)} description={agentAbout(pickedChat)} agent={pickedChat}/>}{backButton}{statusToggle(true)}</>, mobileSlot)}
    {visible && statusOpen && narrow && <Modal title="Sidebar" onClose={() => setStatusOpen(false)}><ChatStatusPanel live={live} onClose={closeStatus} agent={panelAgent} onNavigate={closeStatus}/></Modal>}
    {visible && pickerOpen && <Modal title="Chats" onClose={() => setPickerOpen(false)}>
      <input type="search" aria-label="Search agents and messages" placeholder="Search agents and messages…" value={query} onChange={event => setQuery(event.target.value)}/>
      
      <nav className="terminal-picker-list chat-picker-tree" aria-label="Choose a chat">{listReady ? renderTree(tree, handle => { open(handle); setPickerOpen(false); }, true) : skeleton}</nav>
      {listReady && !shown.length && <p className="small muted">{needle ? "No agent matches that name." : "No pinned agents. Search to find others."}</p>}
      <ChatMessageSearch query={searched} onPick={() => setPickerOpen(false)}/></Modal>}
    
    <aside data-navigation-scroll className="terminal-agents" aria-label="Agents">
      {!narrow && <button type="button" className="chat-agents-toggle" aria-expanded={!rail} aria-label={rail ? "Expand agent list" : "Collapse agent list"} title={rail ? "Expand agent list" : "Collapse agent list"} onClick={toggleRail}><Icon name="panel-left" size={15}/></button>}
      <button type="button" className="terminal-agents-search" aria-label="Search agents" title="Search agents" onClick={() => setPickerOpen(true)}><Icon name="users" size={15}/></button>
      <input type="search" aria-label="Search agents and messages" placeholder="Search agents and messages…" value={query} onChange={event => setQuery(event.target.value)}/>
      <nav aria-label="Agent chats">{listReady ? renderTree(sidebarTree, open) : skeleton}</nav>
      {listReady && !shown.length && <p className="small muted">{needle ? "No agent matches that name." : "No pinned agents. Search to find others."}</p>}
      
      {!pickerOpen && <ChatMessageSearch query={searched}/>}
    </aside>
    <div className="chat-sidebar-resize" role="separator" aria-orientation="vertical" aria-label="Resize the agent list" tabIndex={0} aria-valuemin={220} aria-valuemax={440} aria-valuenow={sidebarWidth} onPointerDown={resizeSidebar} onKeyDown={nudgeSidebar}/>
    <div className="terminal-main" ref={chatColumn}>
      <div className="chat-workspace-heading">{backButton}{statusToggle(true)}</div>
      {error && <p role="alert" className="terminal-error">{error}</p>}
      {mountOrder.current.map(handle => {
            const agent = residentLink && handle === selected ? mainResident :
                people.find(item => item.handle === handle) ?? guests.find(item => item.handle === handle);
            return agent ? <AgentChat key={`${handle}:${agent.session_uuid}:chat`} agent={agent} active={visible && selected === handle} phoneSwitchSlot={switchSlot} switchDrafts={switchDrafts.current}/> : selected === handle && (loaded && guestsLoaded ? <div className="terminal-empty" key={handle}>Agent unavailable.</div>
                : <div className="skel-chat-col" key={handle} {...SKELETON_ARIA} aria-label="Loading chat" dangerouslySetInnerHTML={{ __html: chatColumnSkeleton }}/>);
        })}
      {!selected && <div className="terminal-empty"><Icon name="chat" size={32}/><h1>No chat open</h1></div>}
    </div>
    {statusOpen && !narrow && !showLink && <ChatStatusPanel live={live} onClose={closeStatus} agent={panelAgent}/>}
    {showLink && link && <LinkPanel link={link} onClose={closeLink}/>}
  </main>;
}
