import type { LedgerAgent } from "./api";
import { isAgentRunning } from "./components/AgentPresence";
const RECENT_MS = 2 * 60 * 60000;
export function currentChatAgent(agent: LedgerAgent, now = Date.now()): boolean {
    const messageAt = Date.parse(agent.last_message_at ?? "");
    return isAgentRunning(agent, now) || agent.has_open_obligation === true
        || Number.isFinite(messageAt) && messageAt >= now - RECENT_MS;
}
export function showChatAgent(agent: LedgerAgent, options: {
    assistant: string | null;
    pins: string[];
    query: string;
    byHandle?: ReadonlyMap<string, LedgerAgent>;
    now?: number;
}): boolean {
    if (agent.incognito || agent.handle === options.assistant)
        return true;
    const needle = options.query.trim().toLowerCase();
    if (needle)
        return `${agent.display_name || agent.handle} ${agent.handle} ${agent.launch_name || ""} ${agent.machine || ""} ${agent.purpose || ""}`.toLowerCase().includes(needle);
    if (options.pins.includes(agent.handle))
        return true;
    return underPin(agent, options.pins, options.byHandle, options.now ?? Date.now());
}
const NESTS = new Set(["agent", "session", "resident"]);
function underPin(agent: LedgerAgent, pins: string[], byHandle: ReadonlyMap<string, LedgerAgent> | undefined, now: number): boolean {
    if (!byHandle)
        return false;
    const seen = new Set<string>();
    for (let at: LedgerAgent | undefined = agent; at && !seen.has(at.handle); at = byHandle.get(at.parent_handle ?? "")) {
        seen.add(at.handle);
        if (!currentChatAgent(at, now))
            return false;
        const parent = at.parent_handle;
        if (!parent || parent === at.handle || (at.parent_kind && !NESTS.has(at.parent_kind)))
            return false;
        if (pins.includes(parent))
            return byHandle.has(parent);
    }
    return false;
}
export function launchAlias(agent: Pick<LedgerAgent, "launch_name" | "display_name" | "handle">): string | null {
    const name = (agent.display_name || agent.handle).toLowerCase();
    return agent.launch_name && agent.launch_name.toLowerCase() !== name ? agent.launch_name : null;
}
