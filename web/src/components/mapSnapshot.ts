import type { AgentNetwork, LedgerAgent } from "../api";
import { isAgentRunning } from "./AgentPresence";
import type { HierarchyTie } from "./MapHierarchy";
export interface AgentsRead {
    agents: LedgerAgent[];
    at: number;
}
type Stored = {
    version: 1;
    agents?: AgentsRead;
    network?: AgentNetwork;
    ties?: HierarchyTie[];
};
const KEY = "earmark.map.lastKnown";
export const LAST_KNOWN_MS = 10 * 60000;
const DAY_MS = 24 * 60 * 60000;
let memory: Stored | null = null;
function load(): Stored {
    if (memory)
        return memory;
    try {
        const stored = JSON.parse(localStorage.getItem(KEY) || "null");
        if (stored?.version === 1)
            return memory = stored;
    }
    catch { }
    return memory = { version: 1 };
}
function save(next: Stored) {
    memory = next;
    try {
        localStorage.setItem(KEY, JSON.stringify(next));
    }
    catch { }
}
const lastActivity = (a: LedgerAgent) => Math.max(...[a.last_at, a.last_seen, a.last_message_at].map(value => Date.parse(value || "") || 0));
export function lastKnownAgents(): AgentsRead | null {
    const stored = load().agents;
    return stored ? { ...stored, agents: stored.agents.filter(a => !a.incognito) } : null;
}
export function lastKnownNetwork(hours: number): AgentNetwork | null {
    const network = load().network;
    return network?.hours === hours ? network : null;
}
export function rememberAgents(read: AgentsRead) {
    const agents = read.agents.filter(a => !a.incognito && (isAgentRunning(a, read.at) || lastActivity(a) >= read.at - DAY_MS));
    save({ ...load(), agents: { at: read.at, agents } });
}
export function rememberNetwork(network: AgentNetwork) { save({ ...load(), network }); }
export function lastKnownTies(): HierarchyTie[] | null { return load().ties ?? null; }
export function rememberTies(ties: HierarchyTie[]) { save({ ...load(), ties }); }
export function forgetLastKnown() { memory = null; try {
    localStorage.removeItem(KEY);
}
catch { } }
export function presenceTime(read: AgentsRead | null, settled: boolean, failed: boolean, now = Date.now()): number {
    if (!read || settled || failed || now - read.at > LAST_KNOWN_MS)
        return now;
    return read.at;
}
