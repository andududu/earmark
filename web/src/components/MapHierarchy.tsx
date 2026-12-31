import { api, type LedgerAgent } from "../api";
import { operationsApi, type Assignment, type Hierarchy } from "../operationsApi";
import { knownRejection } from "../settingsApi";
import type { Point } from "./networkLayout";
import { BIG_NODE, lineageColor, tieGeometry } from "./mapTree";
export type HierarchyRead = {
    state: "loading";
} | {
    state: "unavailable";
    reason: string;
} | {
    state: "ready";
    hierarchy: Hierarchy;
    stale: boolean;
};
export interface HierarchyTie {
    parent: string;
    child: string;
    verified: boolean;
    source?: "assignment" | "launch";
}
const NOT_SERVED = "not on this hub";
export function unavailableReason(status: number | null): string {
    if (status === 404)
        return NOT_SERVED;
    if (status === 401 || status === 403)
        return "sign in";
    return "read failed";
}
export const readHierarchy = (): Promise<{
    read: Hierarchy | null;
    status: number | null;
}> => operationsApi.hierarchy().then(read => ({ read, status: null }), (e: unknown) => ({ read: null, status: knownRejection(e)?.status ?? null }));
export function pollHierarchy(apply: (update: (previous: HierarchyRead) => HierarchyRead) => void, options: {
    read?: typeof readHierarchy;
    everyMs?: number;
} = {}): {
    stop: () => void;
} {
    const read = options.read ?? readHierarchy;
    let stopped = false, pending = false, overdue = false, shown = false;
    const refresh = () => {
        if (stopped)
            return;
        if (pending) {
            if (shown && !overdue) {
                overdue = true;
                apply(previous => previous.state === "ready" && !previous.stale ? { ...previous, stale: true } : previous);
            }
            return;
        }
        pending = true;
        overdue = false;
        void read().then(outcome => { if (!stopped) {
            shown ||= outcome.read !== null;
            apply(previous => nextHierarchy(previous, outcome));
        } })
            .finally(() => { pending = false; });
    };
    refresh();
    const timer = setInterval(refresh, options.everyMs ?? 15000);
    return { stop: () => { stopped = true; clearInterval(timer); } };
}
export function nextHierarchy(previous: HierarchyRead, outcome: {
    read: Hierarchy | null;
    status: number | null;
}): HierarchyRead {
    if (outcome.read)
        return { state: "ready", hierarchy: outcome.read, stale: false };
    if (outcome.status === null && previous.state === "ready")
        return { ...previous, stale: true };
    return { state: "unavailable", reason: unavailableReason(outcome.status) };
}
export function hierarchyTies(nodes: Assignment[]): HierarchyTie[] {
    const byId = new Map(nodes.map(n => [n.assignmentId, n]));
    const ties = new Map<string, HierarchyTie>();
    for (const n of nodes) {
        const parent = n.parentAssignmentId ? byId.get(n.parentAssignmentId) : undefined;
        if (!parent || parent.identity.handle === n.identity.handle)
            continue;
        const key = `${parent.identity.handle}>${n.identity.handle}`;
        const verified = parent.identity.verified && n.identity.verified;
        ties.set(key, { parent: parent.identity.handle, child: n.identity.handle, verified: verified || !!ties.get(key)?.verified });
    }
    return [...ties.values()];
}
export const hierarchyFailed = (read: HierarchyRead) => read.state === "unavailable" && read.reason !== NOT_SERVED;
export function tiesSettled(state: {
    edgesRead: boolean;
    edgesWaitOver: boolean;
    hierarchy: HierarchyRead;
    hierarchyWaitOver: boolean;
    remembered: boolean;
}) {
    const { edgesRead, edgesWaitOver, hierarchy, hierarchyWaitOver, remembered } = state;
    if (remembered)
        return edgesRead && hierarchy.state !== "loading" && !hierarchyFailed(hierarchy);
    return (edgesRead || edgesWaitOver) && (hierarchy.state !== "loading" || hierarchyWaitOver);
}
export function HierarchyTieLines({ ties, position, name, selected, focus, big = null, inactive }: {
    ties: HierarchyTie[];
    position: (handle: string) => Point;
    name: (handle: string) => string;
    selected: string | null;
    focus?: ReadonlySet<string> | null;
    big?: string | null;
    inactive?: ReadonlySet<string>;
}) {
    return <g className="map-ties">{ties.map(t => {
            const { path, head } = tieGeometry(position(t.parent), position(t.child), t.parent === big ? BIG_NODE : 1, t.child === big ? BIG_NODE : 1);
            const focused = focus ? focus.has(t.parent) && focus.has(t.child) : !selected || selected === t.parent || selected === t.child;
            const stale = !!inactive && (inactive.has(t.parent) || inactive.has(t.child));
            return <g key={`${t.parent}:${t.child}`} data-tie={`${t.parent}:${t.child}`} className={`map-tie ${t.verified ? "" : "unverified"} ${focused ? "" : "dimmed"}${t.source === "launch" ? " launch" : ""}${stale ? " inactive" : ""}`} style={stale ? undefined : { color: lineageColor(t.parent) }}>
      <path className="map-tie-line" d={path}/><path className="map-tie-head" d={head}/>
      <title>{t.source === "launch" ? `${name(t.parent)} launched ${name(t.child)} · recorded with the launch` : `${name(t.parent)} → ${name(t.child)} · recorded parent tie${t.verified ? "" : " · binding not verified"}`}</title>
    </g>;
        })}</g>;
}
export interface LaunchEdge {
    launch_id: number;
    parent: {
        kind: string;
        handle: string | null;
        session_uuid: string | null;
    };
    child: {
        handle: string | null;
        session_uuid: string | null;
    };
}
const id = (value: unknown) => typeof value === "string" && value ? value : null;
const launchEdge = (value: any): value is LaunchEdge => !!value && typeof value.launch_id === "number"
    && !!value.parent && typeof value.parent.kind === "string" && !!value.child;
export const readLaunchEdges = (): Promise<LaunchEdge[] | null> => api.fleet().then(data => Array.isArray(data?.hierarchy) ? data.hierarchy.filter(launchEdge) : [], () => null);
export function launchTies(edges: LaunchEdge[], agents: Pick<LedgerAgent, "handle" | "session_uuid" | "external">[]): HierarchyTie[] {
    const sessions = new Map<string, string | null>();
    for (const a of agents) {
        const key = a.session_uuid?.toLowerCase();
        if (!key || a.external)
            continue;
        sessions.set(key, sessions.has(key) && sessions.get(key) !== a.handle ? null : a.handle);
    }
    const bySession = (uuid: string | null) => uuid ? sessions.get(uuid.toLowerCase()) ?? null : null;
    const ties = new Map<string, HierarchyTie>();
    for (const e of edges) {
        const parent = (e.parent.kind === "agent" || e.parent.kind === "resident") ? id(e.parent.handle) : e.parent.kind === "session" ? bySession(id(e.parent.session_uuid)) : null;
        const child = id(e.child.handle) ?? bySession(id(e.child.session_uuid));
        if (!parent || !child || parent === child)
            continue;
        ties.set(`${parent}>${child}`, { parent, child, verified: true, source: "launch" });
    }
    return [...ties.values()];
}
export function mergeTies(assignments: HierarchyTie[], launches: HierarchyTie[]): HierarchyTie[] {
    const ties = new Map(launches.map(t => [`${t.parent}>${t.child}`, t]));
    for (const t of assignments)
        ties.set(`${t.parent}>${t.child}`, t);
    return [...ties.values()];
}
