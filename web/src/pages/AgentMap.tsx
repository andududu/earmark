import { agentProjectLabel } from "../components/agentProject";
import AgentDescription from "../components/AgentDescription";
import { useNavigationRoot } from "../navigation";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api, type AgentNetwork, type LedgerAgent } from "../api";
import { isAgentRunning, usePresenceClock } from "../components/AgentPresence";
import AgentName from "../components/AgentName";
import { agentAvatarUri, isAvatarTile } from "../components/AgentAvatar";
import AgentLocation from "../components/AgentLocation";
import Icon from "../components/Icon";
import { Dropdown } from "../components/Dropdown";
import { networkLayout, type Point } from "../components/networkLayout";
import { lastKnownAgents, lastKnownNetwork, lastKnownTies, presenceTime, rememberAgents, rememberNetwork, rememberTies, type AgentsRead } from "../components/mapSnapshot";
import { useLedgerRevision, useRuntimeRevision } from "../live";
import MapPackets, { edgeCurve, type MapPacket } from "../components/MapPackets";
import { HierarchyTieLines, hierarchyFailed, hierarchyTies, launchTies, mergeTies, pollHierarchy, readLaunchEdges, tiesSettled, type HierarchyRead, type LaunchEdge } from "../components/MapHierarchy";
import { chatHref, messageHref, residentHandle, subscribeResidentHandle } from "../homeRoute";
import { BIG_NODE, lineage, mapTree, stageFit, treeLayout } from "../components/mapTree";
import "./agent-map.css";
const nameOf = (a: LedgerAgent) => a.display_name || a.handle;
const INITIAL_CAMERA = { x: 0, y: 0, zoom: 1 };
const GHOST_AGE_MS = 24 * 60 * 60 * 1000;
const HIDE_INACTIVE_KEY = "earmark.map.hideInactive.v2", OLD_HIDE_INACTIVE_KEY = "earmark.map.hideInactive";
const FOLDED_KEY = "earmark.map.folded";
const lastActivity = (a: LedgerAgent) => Math.max(...[a.last_at, a.last_seen, a.last_message_at].map(value => Date.parse(value || "") || 0));
const short = (name: string) => name.length > 19 ? name.slice(0, 17) + "…" : name;
const ring = (n: number, radius: number, r: number, turn = 0) => Array.from({ length: n }, (_, i) => {
    const a = (i / n + turn) * 2 * Math.PI - Math.PI / 2;
    return [500 + radius * Math.cos(a), 350 + radius * Math.sin(a), r] as const;
});
const SKELETON_NODES = [[500, 350, 30] as const, ...ring(5, 130, 24), ...ring(7, 235, 24, 1 / 14)];
export default function AgentMap({ active = true }: {
    active?: boolean;
}) {
    const [configuredResident, setConfiguredResident] = useState(residentHandle);
    useEffect(() => subscribeResidentHandle(() => setConfiguredResident(residentHandle())), []);
    const [agentsRead, setAgentsRead] = useState<AgentsRead | null>(() => lastKnownAgents());
    const [network, setNetwork] = useState<AgentNetwork | null>(() => lastKnownNetwork(1));
    const [settled, setSettled] = useState(false);
    const [agentsError, setAgentsError] = useState("");
    const [networkError, setNetworkError] = useState("");
    const error = agentsError || networkError;
    const loaders = useRef<{
        agents: () => void;
        network: () => void;
    } | null>(null);
    const runtimeRevision = useRuntimeRevision(), ledgerRevision = useLedgerRevision();
    const [hierarchy, setHierarchy] = useState<HierarchyRead>({ state: "loading" });
    const [launchEdges, setLaunchEdges] = useState<LaunchEdge[]>([]);
    const [edgesLoaded, setEdgesLoaded] = useState(false);
    const [hierarchyWaitOver, setHierarchyWaitOver] = useState(false);
    const [edgesWaitOver, setEdgesWaitOver] = useState(false);
    const [cachedTies] = useState(() => lastKnownTies());
    useEffect(() => {
        const hierarchyTimer = setTimeout(() => setHierarchyWaitOver(true), 1200), edgesTimer = setTimeout(() => setEdgesWaitOver(true), 2000);
        return () => { clearTimeout(hierarchyTimer); clearTimeout(edgesTimer); };
    }, []);
    const [hours, setHours] = useState(1);
    const [hideInactive, setHideInactiveState] = useState(() => { try {
        localStorage.removeItem(OLD_HIDE_INACTIVE_KEY);
        return localStorage.getItem(HIDE_INACTIVE_KEY) !== "0";
    }
    catch {
        return true;
    } });
    const setHideInactive = (hide: boolean) => { setHideInactiveState(hide); try {
        localStorage.setItem(HIDE_INACTIVE_KEY, hide ? "1" : "0");
    }
    catch { } };
    const [selected, setSelected] = useState<string | null>(null);
    useNavigationRoot("#map", () => setSelected(null));
    useEffect(() => {
        const read = () => {
            if (window.location.hash.split("?")[0] === "#map")
                setSelected(new URLSearchParams(window.location.hash.split("?")[1]).get("agent"));
        };
        read();
        window.addEventListener("hashchange", read);
        return () => window.removeEventListener("hashchange", read);
    }, []);
    const selectAgent = (handle: string | null) => {
        setSelected(handle);
        window.location.hash = handle ? `#map?agent=${encodeURIComponent(handle)}` : "#map";
    };
    const [hovered, setHovered] = useState<string | null>(null);
    const [folded, setFoldedState] = useState<Set<string>>(() => { try {
        const v = JSON.parse(localStorage.getItem(FOLDED_KEY) || "[]");
        return new Set(Array.isArray(v) ? v.filter(x => typeof x === "string") : []);
    }
    catch {
        return new Set();
    } });
    const toggleFold = (handle: string) => setFoldedState(old => {
        const next = new Set(old);
        if (!next.delete(handle))
            next.add(handle);
        try {
            localStorage.setItem(FOLDED_KEY, JSON.stringify([...next]));
        }
        catch { }
        return next;
    });
    const [motion, setMotion] = useState(() => !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    const [expanded, setExpanded] = useState(false);
    const [camera, setCamera] = useState(INITIAL_CAMERA);
    const [overrides, setOverrides] = useState<Map<string, Point>>(new Map());
    const [documentVisible, setVisible] = useState(!document.hidden);
    const visible = active && documentVisible;
    const [compact, setCompact] = useState(window.matchMedia("(max-width: 480px)").matches);
    const svg = useRef<SVGSVGElement>(null);
    const drag = useRef<{
        start: Point;
        origin: Point;
        handle: string | null;
        moved: boolean;
    } | null>(null);
    const moved = useRef(false);
    const hold = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingTouch = useRef<{
        x: number;
        y: number;
    } | null>(null);
    const touchGrabbed = useRef(false);
    const [grabbing, setGrabbing] = useState(false);
    usePresenceClock(visible);
    useEffect(() => {
        const media = window.matchMedia("(max-width: 480px)");
        const change = () => setCompact(media.matches);
        media.addEventListener("change", change);
        return () => media.removeEventListener("change", change);
    }, []);
    useEffect(() => {
        const onVisibility = () => setVisible(!document.hidden);
        document.addEventListener("visibilitychange", onVisibility);
        return () => document.removeEventListener("visibilitychange", onVisibility);
    }, []);
    useEffect(() => {
        if (!visible)
            return;
        let stopped = false, agentsPending = false, networkPending = false, networkAt = 0;
        setSettled(false);
        const agents = async () => {
            if (agentsPending)
                return;
            agentsPending = true;
            try {
                const read = { agents: await api.mapAgents(), at: Date.now() };
                if (!stopped) {
                    setAgentsRead(read);
                    setSettled(true);
                    setAgentsError("");
                    rememberAgents(read);
                }
            }
            catch (e) {
                if (!stopped)
                    setAgentsError(String(e));
            }
            finally {
                agentsPending = false;
            }
        };
        const links = async () => {
            if (networkPending)
                return;
            networkPending = true;
            networkAt = Date.now();
            try {
                const next = await api.agentNetwork(hours);
                if (!stopped) {
                    setNetwork(next);
                    setNetworkError("");
                    rememberNetwork(next);
                }
            }
            catch (e) {
                if (!stopped)
                    setNetworkError(String(e));
            }
            finally {
                networkPending = false;
            }
        };
        loaders.current = { agents: () => void agents(), network: () => { if (Date.now() - networkAt >= 5000)
                void links(); } };
        void agents();
        void links();
        const timer = setInterval(() => { void agents(); void links(); }, 15000);
        return () => { stopped = true; clearInterval(timer); loaders.current = null; };
    }, [hours, visible]);
    useEffect(() => { loaders.current?.agents(); }, [runtimeRevision]);
    useEffect(() => { loaders.current?.network(); }, [ledgerRevision]);
    useEffect(() => {
        if (!visible)
            return;
        return pollHierarchy(setHierarchy).stop;
    }, [visible]);
    useEffect(() => {
        if (!visible)
            return;
        let stopped = false, pending = false;
        const load = () => {
            if (pending)
                return;
            pending = true;
            void readLaunchEdges().then(edges => { if (!stopped && edges) {
                setLaunchEdges(edges);
                setEdgesLoaded(true);
            } }).finally(() => { pending = false; });
        };
        load();
        const timer = setInterval(load, 30000);
        return () => { stopped = true; clearInterval(timer); };
    }, [visible]);
    useEffect(() => {
        if (!active)
            return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector('.modal-backdrop, [role="dialog"]')) {
                selectAgent(null);
                setExpanded(false);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [active]);
    const zoom = (by: number) => setCamera(c => ({ ...c, zoom: Math.max(0.5, Math.min(3, c.zoom * by)) }));
    useEffect(() => {
        const el = svg.current;
        if (!el)
            return;
        const wheel = (e: WheelEvent) => {
            if (!expanded && window.matchMedia("(max-width: 800px), (pointer: coarse)").matches)
                return;
            e.preventDefault();
            zoom(e.deltaY > 0 ? 0.92 : 1.08);
        };
        el.addEventListener("wheel", wheel, { passive: false });
        return () => el.removeEventListener("wheel", wheel);
    }, [!!agentsRead, expanded]);
    const at = presenceTime(agentsRead, settled, !!agentsError);
    const running = (a?: LedgerAgent) => a?.incognito ? !!a.running : isAgentRunning(a, at);
    const zoomScale = camera.zoom * (compact ? 2 : 1);
    const people = agentsRead?.agents.filter(a => !["human", "earmark"].includes(a.handle)) || [];
    const byHandle = new Map(people.map(a => [a.handle, a]));
    const namedAgents = (handles: string[]) => handles.map((handle, i) => <span key={handle}>{i > 0 && ", "}<AgentName name={byHandle.get(handle)?.display_name || handle} agent={byHandle.get(handle)}/></span>);
    const activity = new Map(network?.nodes.map(n => [n.handle, n]) || []);
    const cutoff = Date.now() - GHOST_AGE_MS;
    const allShown = people.filter(a => a.incognito ? running(a) : running(a) || (!hideInactive && lastActivity(a) >= cutoff))
        .sort((a, b) => Number(running(b)) - Number(running(a)) ||
        Date.parse(activity.get(b.handle)?.last_message_at || b.last_seen || "0") - Date.parse(activity.get(a.handle)?.last_message_at || a.last_seen || "0") || a.handle.localeCompare(b.handle));
    const candidates = allShown.slice(0, 120);
    const ties = useMemo(() => mergeTies(hierarchy.state === "ready" ? hierarchyTies(hierarchy.hierarchy.nodes) : [], launchTies(launchEdges, agentsRead?.agents || [])), [hierarchy, launchEdges, agentsRead?.agents]);
    const liveTiesReady = tiesSettled({ edgesRead: edgesLoaded, edgesWaitOver, hierarchy, hierarchyWaitOver, remembered: !!cachedTies });
    const layoutTies = liveTiesReady ? ties : cachedTies;
    const ready = !!agentsRead && !!layoutTies;
    const tiesKey = JSON.stringify(ties.map(t => [t.parent, t.child, t.source ?? "", t.verified]).sort());
    useEffect(() => { if (liveTiesReady)
        rememberTies(ties); }, [liveTiesReady, tiesKey]);
    const treeKey = JSON.stringify([candidates.map(a => a.handle).sort(), (layoutTies ?? []).map(t => [t.parent, t.child, t.source ?? "", t.verified]).sort(), [...folded].sort()]);
    const tree = useMemo(() => mapTree(candidates.map(a => a.handle), layoutTies ?? [], folded), [treeKey]);
    const shown = candidates.filter(a => !tree.hiddenBy.has(a.handle));
    const handles = new Set(shown.map(a => a.handle));
    const links = (network?.links || []).filter(l => handles.has(l.source) && handles.has(l.target));
    const topology = JSON.stringify([treeKey, shown.map(a => a.handle).sort(), links.map(l => [l.source, l.target]).sort()]);
    const selectedPrivate = !!(selected && byHandle.get(selected)?.incognito);
    useEffect(() => {
        if (selectedPrivate || (settled && agentsRead && selected && !handles.has(selected)))
            setSelected(null);
    }, [selected, topology, settled, agentsRead, selectedPrivate]);
    const featuredResident = shown.some(a => a.handle === configuredResident) ? configuredResident : null;
    const privateChats = shown.filter(a => a.incognito).sort((a, b) => (a.machine || "").localeCompare(b.machine || "") || a.handle.localeCompare(b.handle)).map(a => a.handle);
    const positions = useMemo(() => treeLayout(shown.map(a => a.handle), tree, configuredResident, featuredResident, privateChats) ?? networkLayout(shown.map(a => a.handle), links), [topology, configuredResident, featuredResident]);
    const fit = useMemo(() => stageFit(positions, featuredResident), [positions, featuredResident]);
    const scale = zoomScale * fit;
    const avatarNames = shown.map(a => nameOf(a)).sort().join("\n");
    const avatars = useMemo(() => new Map(shown.map(a => [nameOf(a), agentAvatarUri(nameOf(a))])), [avatarNames]);
    const position = (handle: string) => overrides.get(handle) || positions.get(handle)!;
    const agent = selected && !selectedPrivate && handles.has(selected) ? byHandle.get(selected) : undefined;
    const inactiveHandles = new Set(shown.filter(a => !running(a)).map(a => a.handle));
    const shownTies = [...tree.tieOf.values()].filter(t => handles.has(t.parent) && handles.has(t.child));
    const managed = ties.filter(t => t.source !== "launch"), launched = ties.filter(t => t.source === "launch");
    const reportsTo = managed.filter(t => t.child === selected).map(t => t.parent);
    const coordinates = managed.filter(t => t.parent === selected).map(t => t.child);
    const launchedBy = launched.filter(t => t.child === selected).map(t => t.parent);
    const launchedAgents = launched.filter(t => t.parent === selected).map(t => t.child);
    const selectedLinks = (network?.links || []).filter(l => l.source === selected || l.target === selected);
    const focusHandle = hovered && handles.has(hovered) ? hovered : selected;
    const line = focusHandle ? lineage(focusHandle, tree) : null;
    const focus = line && new Set([...line, ...links.flatMap(l => l.source === focusHandle || l.target === focusHandle ? [l.source, l.target] : [])]);
    const touches = (l: {
        source: string;
        target: string;
    }) => !focusHandle || l.source === focusHandle || l.target === focusHandle;
    const name = (handle: string) => byHandle.get(handle) ? nameOf(byHandle.get(handle)!) : handle;
    const packets: MapPacket[] = !error && motion && visible ? links.flatMap((l, i) => Date.parse(l.last_at) > Date.now() - 300000 && touches(l)
        ? [{ id: `${l.source}:${l.target}`, from: position(l.source), to: position(l.target), reverse: l.last_from !== l.source, duration: (3 + i % 3) * 1000, phase: (i % 4) * 1000 }]
        : []) : [];
    const point = (e: ReactPointerEvent<SVGSVGElement>) => {
        const p = svg.current!.createSVGPoint();
        p.x = e.clientX;
        p.y = e.clientY;
        const local = p.matrixTransform(svg.current!.getScreenCTM()!.inverse());
        return { x: local.x, y: local.y };
    };
    const release = () => {
        if (hold.current)
            clearTimeout(hold.current);
        hold.current = null;
        pendingTouch.current = null;
        drag.current = null;
        touchGrabbed.current = false;
        setGrabbing(false);
    };
    const down = (e: ReactPointerEvent<SVGSVGElement>) => {
        if (e.button !== 0 || !e.isPrimary)
            return;
        release();
        moved.current = false;
        const handle = (e.target as Element).closest("[data-agent]")?.getAttribute("data-agent") || null;
        const candidate = { start: point(e), origin: handle ? position(handle) : { x: camera.x, y: camera.y }, handle, moved: false };
        if (e.pointerType === "touch" && !expanded) {
            pendingTouch.current = { x: e.clientX, y: e.clientY };
            hold.current = setTimeout(() => {
                hold.current = null;
                pendingTouch.current = null;
                drag.current = candidate;
                touchGrabbed.current = true;
                moved.current = true;
                setGrabbing(true);
            }, 300);
        }
        else {
            drag.current = candidate;
            if (e.pointerType === "touch") {
                touchGrabbed.current = true;
                setGrabbing(true);
            }
        }
    };
    const move = (e: ReactPointerEvent<SVGSVGElement>) => {
        const pending = pendingTouch.current;
        if (pending && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > 8)
            release();
        if (!drag.current)
            return;
        const p = point(e), d = drag.current, dx = p.x - d.start.x, dy = p.y - d.start.y;
        if (Math.hypot(dx, dy) > 4)
            d.moved = moved.current = true;
        if (!d.moved)
            return;
        if (!e.currentTarget.hasPointerCapture(e.pointerId))
            e.currentTarget.setPointerCapture(e.pointerId);
        if (d.handle)
            setOverrides(old => new Map(old).set(d.handle!, { x: d.origin.x + dx / scale, y: d.origin.y + dy / scale }));
        else
            setCamera(c => ({ ...c, x: d.origin.x + dx, y: d.origin.y + dy }));
    };
    const up = (e: ReactPointerEvent<SVGSVGElement>) => {
        const dragged = drag.current?.moved ? drag.current.handle : null;
        release();
        if (e.currentTarget.hasPointerCapture(e.pointerId))
            e.currentTarget.releasePointerCapture(e.pointerId);
        if (dragged && e.pointerType !== "touch") {
            const under = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-agent]")?.getAttribute("data-agent") || null;
            setHovered(under);
        }
    };
    useEffect(() => {
        const el = svg.current;
        release();
        if (!active || !el)
            return;
        const touchMove = (e: TouchEvent) => {
            if (e.touches.length !== 1) {
                release();
                return;
            }
            if (touchGrabbed.current)
                e.preventDefault();
        };
        const touchStart = (e: TouchEvent) => { if (e.touches.length !== 1)
            release(); };
        const hidden = () => { if (document.hidden)
            release(); };
        el.addEventListener("touchstart", touchStart, { passive: true });
        el.addEventListener("touchmove", touchMove, { passive: false });
        el.addEventListener("touchend", release);
        el.addEventListener("touchcancel", release);
        window.addEventListener("blur", release);
        document.addEventListener("visibilitychange", hidden);
        return () => {
            release();
            el.removeEventListener("touchstart", touchStart);
            el.removeEventListener("touchmove", touchMove);
            el.removeEventListener("touchend", release);
            el.removeEventListener("touchcancel", release);
            window.removeEventListener("blur", release);
            document.removeEventListener("visibilitychange", hidden);
        };
    }, [active, expanded]);
    const loadingRange = !!network && network.hours !== hours;
    const waiting = !ready || (!shown.length && (!agentsRead || !settled));
    const [slowFirstRead, setSlowFirstRead] = useState(false);
    useEffect(() => {
        if (agentsRead)
            return;
        const timer = setTimeout(() => setSlowFirstRead(true), 1500);
        return () => clearTimeout(timer);
    }, [!agentsRead]);
    return <main className={`agent-map ${expanded ? "map-expanded" : ""} ${motion && visible ? "map-motion" : ""}`}>
    <div className="map-toolbar"><div className="map-stats"><span className={`map-live ${error || hierarchyFailed(hierarchy) ? "disconnected" : ""}`}><i />{error || hierarchyFailed(hierarchy) ? "Reconnecting" : !agentsRead ? (slowFirstRead ? "Connecting" : <span className="map-live-pending" aria-label="Connecting"/>) : !settled || loadingRange ? "Updating" : "Live"}</span></div>
      <div className="map-filters"><label><input type="checkbox" checked={hideInactive} onChange={e => { setHideInactive(e.target.checked); if (e.target.checked && agent && !running(agent))
        setSelected(null); }}/> Hide inactive</label>
        <Dropdown className="map-range" ariaLabel="Conversation window" value={String(hours)} onChange={value => setHours(Number(value))} triggerClassName="dropdown-pill" options={[{ value: "1", label: "Last hour" }, { value: "24", label: "Last 24 hours" }, { value: "168", label: "Last 7 days" }]}/>
        <button className="map-icon-button map-expand-control" aria-expanded={expanded} aria-label={expanded ? "Collapse map" : "Expand map"} title={expanded ? "Collapse map" : "Expand map"} onClick={() => setExpanded(!expanded)}><Icon name={expanded ? "collapse" : "expand"} size={15}/></button>
      </div></div>
    {error && <p className="map-notice" role="alert">Couldn’t refresh the map. {agentsRead ? "Showing the last snapshot." : error}</p>}
    <div className={`map-workspace ${agent ? "has-agent" : ""}`}>
      <section className={`map-stage ${ready ? "map-ready" : "map-pending"}`} aria-label="Agent connection graph" aria-busy={!ready}>
        <svg ref={svg} className={`map-canvas ${grabbing ? "map-grabbed" : ""}`} viewBox="0 0 1000 700" aria-label="Agent network" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onLostPointerCapture={e => { if (e.target === e.currentTarget)
        up(e); }} onContextMenu={e => { if (pendingTouch.current || touchGrabbed.current)
        e.preventDefault(); }} onClickCapture={e => { if (moved.current && e.detail > 0) {
        e.preventDefault();
        e.stopPropagation();
    } }}>
          <defs><clipPath id="map-avatar-round" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath><pattern id="map-grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M 40 0 L 0 0 0 40" fill="none" style={{ stroke: "var(--map-dim)" }} strokeOpacity=".1" strokeWidth=".7"/></pattern></defs>
          <rect width="1000" height="700" fill="url(#map-grid)" aria-hidden="true"/>
          <g className="map-orbits" aria-hidden="true"><circle cx="500" cy="350" r="130"/><circle cx="500" cy="350" r="235"/><circle cx="500" cy="350" r="335"/><path d="M500 30v35M500 635v35M135 350h35M830 350h35"/>
            {Array.from({ length: 65 }, (_, i) => <circle className="map-star" key={i} cx={(i * 137.51 + 23) % 990} cy={(i * 83.27 + 17) % 690} r={i % 3 === 0 ? 1.3 : 0.7}/>)}</g>
          
          <g className={`map-skeleton ${waiting ? "" : "done"}`} aria-hidden="true">{SKELETON_NODES.map(([x, y, r], i) => <g key={i} transform={`translate(${x} ${y})`}><circle r={r}/><rect x={-16} y={r + 12} width={32} height={6} rx={3}/></g>)}</g>
          <g className={`map-layer ${ready ? "ready" : ""}`} transform={`translate(${500 + camera.x} ${350 + camera.y}) scale(${scale}) translate(-500 -350)`}>
            <HierarchyTieLines ties={shownTies} position={position} name={name} selected={selected} focus={line} big={featuredResident} inactive={inactiveHandles}/>
            {links.map(l => {
            const a = position(l.source), b = position(l.target), focused = touches(l);
            const fresh = !error && Date.parse(l.last_at) > Date.now() - 300000;
            const { path } = edgeCurve(a, b);
            return <g className={`map-edge ${focused ? "" : "dimmed"} ${fresh ? "recent" : ""}`} key={`${l.source}:${l.target}`}>
                <path className="map-edge-line" d={path} strokeWidth={Math.min(3.5, .7 + Math.log2(l.count + 1) * .45)}/>
                <a href={messageHref(l.last_message_id)} aria-label={`${name(l.source)} and ${name(l.target)}: ${l.count} messages. Open conversation.`}><path className="map-edge-hit" d={path}/><title>{name(l.source)} ↔ {name(l.target)} · {l.count} messages · {l.dm} DMs, {l.reply} replies, {l.mention} mentions</title></a>
              </g>;
        })}
            {shown.map(a => {
            const p = position(a.handle), live = running(a), focused = !focus || focus.has(a.handle);
            const activate = () => { if (a.incognito)
                window.location.hash = chatHref(a.handle);
            else
                selectAgent(selected === a.handle ? null : a.handle); };
            return <g key={a.handle} data-agent={a.handle} transform={`translate(${p.x} ${p.y})`} className={`map-node ${live ? "running" : "ghost"} ${a.incognito ? "incognito" : ""} ${selected === a.handle ? "selected" : ""} ${focused ? "" : "dimmed"}`} role="button" tabIndex={0} aria-label={a.incognito ? `${nameOf(a)} · Private chat · ${a.machine || "No device"}. Open chat.` : `${nameOf(a)} · ${live ? "Running" : "Inactive"} · ${a.machine || "No device"}`} aria-pressed={a.incognito ? undefined : selected === a.handle} onPointerEnter={() => setHovered(a.handle)} onPointerLeave={() => { if (drag.current?.handle !== a.handle)
                setHovered(h => h === a.handle ? null : h); }} onClick={() => { if (!moved.current)
                activate(); }} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                activate();
            } }}>
                <title>{a.incognito ? `${nameOf(a)} · Private chat` : `${nameOf(a)} · ${a.description || a.purpose || a.bio || a.handle}`}</title>
                <g className="map-node-body" transform={a.handle === featuredResident ? `scale(${BIG_NODE})` : undefined}>
                <circle className="map-node-aura" r="42"/><circle className="map-node-orbit" r="32"/><circle className="map-node-core" r="24"/>
                {avatars.get(nameOf(a)) ? isAvatarTile(avatars.get(nameOf(a)))
                    ? <image className="map-node-avatar avatar-tile" href={avatars.get(nameOf(a))!} x="-23" y="-23" width="46" height="46" preserveAspectRatio="xMidYMid slice" clipPath="url(#map-avatar-round)" aria-hidden="true"/>
                    : <image className="map-node-avatar" href={avatars.get(nameOf(a))!} x="-19" y="-19" width="38" height="38" aria-hidden="true"/> : <text className="map-node-emoji" textAnchor="middle" y="8" aria-hidden="true">{nameOf(a).slice(0, 1)}</text>}
                <circle className="map-node-presence" cx="20" cy="-19" r="4"/>
                {a.incognito && <g className="map-node-private" transform="translate(-21 -20)" aria-hidden="true"><circle r="9"/><g transform="translate(-6 -6)"><Icon name="eyeOff" size={12}/></g></g>}
                <text className="map-node-name" textAnchor="middle" y="51">{short(nameOf(a))}</text>
                {agentProjectLabel(a) && <text className="map-node-project" textAnchor="middle" y="66" aria-label={agentProjectLabel(a)}>{short(agentProjectLabel(a))}</text>}
                <text className="map-node-device" textAnchor="middle" y="80">{short(a.machine || "unassigned")}</text>
                </g>
              </g>;
        })}
            <g className="map-folds">{shown.filter(a => tree.childrenOf.get(a.handle)?.length || tree.hiddenCount.get(a.handle)).map(a => {
            const p = position(a.handle), hidden = tree.hiddenCount.get(a.handle) || 0;
            return <g key={a.handle} className={`map-fold ${hidden ? "folded" : ""} ${focusHandle === a.handle ? "shown" : ""}`} transform={`translate(${p.x + 26 * (a.handle === featuredResident ? BIG_NODE : 1)} ${p.y + 22 * (a.handle === featuredResident ? BIG_NODE : 1)})`} role="button" tabIndex={0} aria-expanded={!hidden} aria-label={hidden ? `Show the ${hidden} ${hidden === 1 ? "agent" : "agents"} under ${nameOf(a)}` : `Fold the agents under ${nameOf(a)}`} onPointerEnter={() => setHovered(a.handle)} onPointerLeave={() => setHovered(h => h === a.handle ? null : h)} onClick={() => { if (!moved.current)
                toggleFold(a.handle); }} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                toggleFold(a.handle);
            } }}>
                <rect x={hidden ? -14 : -8} y="-8" width={hidden ? 28 : 16} height="16" rx="8"/><text textAnchor="middle" y="3.5">{hidden ? `+${hidden}` : "−"}</text>
              </g>;
        })}</g>
          </g>
        </svg>
        {ready && packets.length > 0 && <MapPackets packets={packets} camera={camera} scale={scale}/>}
        {!shown.length && !waiting && <div className="map-empty"><Icon name="network" size={32}/>
          <p>{!people.length ? "No agents."
                : hideInactive ? `No agents are running. ${people.length} known ${people.length === 1 ? "agent is" : "agents are"} registered but inactive.`
                    : `No agents have been active in this window. ${people.length} known ${people.length === 1 ? "agent is" : "agents are"} registered but quiet.`}</p>
          {settled && !!people.length && hideInactive && <button onClick={() => setHideInactive(false)}>Show inactive</button>}
          {settled && !!people.length && <a className="linkish small" href="#chats">Find a known agent in Chats</a>}</div>}
        <div className="map-stage-footer"><span><span className="map-pointer-hint"/><span className="map-touch-hint">{grabbing ? "Lift to release" : "Swipe to scroll · hold to move"}</span></span><div><button className="map-icon-button" onClick={() => zoom(1 / 1.2)} aria-label="Zoom out">−</button><button className="map-reset" onClick={() => { setCamera(INITIAL_CAMERA); setOverrides(new Map()); }} aria-label="Reset map view">{Math.round(camera.zoom * 100)}%</button><button className="map-icon-button" onClick={() => zoom(1.2)} aria-label="Zoom in">+</button></div></div>
      </section>
      {agent && <aside className="map-sidebar" aria-label={`${nameOf(agent)} details`}>
        <section className="map-agent-detail"><div className="map-detail-top"><span /><button className="map-icon-button" aria-label="Clear agent selection" onClick={() => selectAgent(null)}><Icon name="x"/></button></div>
          <h2><AgentName name={nameOf(agent)} agent={agent}/><AgentLocation agent={agent} name={nameOf(agent)}/></h2>
          <span className={`map-agent-state ${running(agent) ? "running" : ""}`}><i />{running(agent) ? "Running" : "Inactive"} · {agent.machine || "No device"}</span>
          {!agent.incognito && <AgentDescription agent={agent} key={agent.handle}/>}
          {agent.purpose && (agent.description || agent.bio) && <p className="muted small">Working on: {agent.purpose}</p>}
          {(reportsTo.length > 0 || coordinates.length > 0 || launchedBy.length > 0 || launchedAgents.length > 0) && <div className="map-hierarchy-detail">
            {reportsTo.length > 0 && <p>Reports to {namedAgents(reportsTo)}</p>}
            {coordinates.length > 0 && <p>Coordinates {namedAgents(coordinates)}</p>}
            {launchedBy.length > 0 && <p>Launched by {namedAgents(launchedBy)}</p>}
            {launchedAgents.length > 0 && <p>Launched {namedAgents(launchedAgents)}</p>}</div>}
          
          <div className="map-agent-actions"><a className="btn secondary" href={chatHref(agent.handle)}><Icon name="chat"/> Chat</a></div>
          {selectedLinks.length > 0 && <div className="map-connections">{selectedLinks.map(l => { const other = l.source === selected ? l.target : l.source; return <a href={messageHref(l.last_message_id)} key={other}><span><AgentName name={name(other)} agent={byHandle.get(other)}/></span><span>{l.count} <Icon name="send" size={11}/></span></a>; })}</div>}
        </section>
      </aside>}
    </div>
    <footer className="map-legend"><div>{privateChats.length > 0 && <span><Icon name="eyeOff" size={11}/> Private</span>}<span><i className="map-running-dot"/> Running</span><span><i className="map-line-key"/> Messages</span>{shownTies.some(t => t.source !== "launch") && <span><i className="map-tie-key"/> Reports to</span>}{shownTies.some(t => t.source === "launch") && <span><i className="map-tie-key launch"/> Launched by</span>}{shownTies.some(t => inactiveHandles.has(t.parent) || inactiveHandles.has(t.child)) && <span><i className="map-tie-key inactive"/> Inactive</span>}<span><i className="map-signal-dot"/> Last 5 min</span></div><button aria-pressed={motion} onClick={() => setMotion(!motion)}>{motion ? "Pause motion" : "Resume motion"}</button></footer>
  </main>;
}
