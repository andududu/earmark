import type { LedgerAgent } from "./api";
export function residentEntry(agents: LedgerAgent[], guests: LedgerAgent[], handle: string): LedgerAgent | undefined {
    if (!handle || guests.some(g => g.handle === handle))
        return undefined;
    const rows = agents.filter(a => a.handle === handle);
    const agent = rows[0];
    return rows.length === 1 && agent.external === 0 && !agent.incognito ? agent : undefined;
}
export type AgentNode = {
    agent: LedgerAgent;
    children: AgentNode[];
};
export type DeviceGroup = {
    device: string;
    nodes: AgentNode[];
};
const nameOf = (agent: LedgerAgent) => agent.display_name || agent.handle;
const byName = (a: AgentNode, b: AgentNode) => nameOf(a.agent).localeCompare(nameOf(b.agent));
export function chatSidebar(agents: LedgerAgent[], assistant: string | null, pins: string[] = [], layout: "tree" | "rail" = "tree"): {
    assistant: AgentNode | null;
    pinned: AgentNode[];
    private: AgentNode[];
    groups: DeviceGroup[];
} {
    const pinOrder = new Map(pins.map((handle, i) => [handle, i]));
    const byHandle = new Map(agents.map(agent => [agent.handle, agent]));
    const edges = new Map<string, string>();
    for (const agent of agents) {
        const parent = agent.parent_handle;
        if (agent.handle === assistant || agent.incognito || !parent || parent === agent.handle)
            continue;
        if (pinOrder.has(agent.handle) && (layout === "rail" || parent === assistant))
            continue;
        if (!byHandle.has(parent) || byHandle.get(parent)?.incognito)
            continue;
        if (agent.parent_kind && agent.parent_kind !== "agent" && agent.parent_kind !== "session" && agent.parent_kind !== "resident")
            continue;
        edges.set(agent.handle, parent);
    }
    const parentOf = (agent: LedgerAgent): string | undefined => {
        const parent = edges.get(agent.handle);
        const seen = new Set([agent.handle]);
        for (let at = parent; at; at = edges.get(at)) {
            if (seen.has(at))
                return at === agent.handle ? undefined : parent;
            seen.add(at);
        }
        return parent;
    };
    const children = new Map<string, LedgerAgent[]>();
    const roots: LedgerAgent[] = [];
    for (const agent of agents) {
        const parent = parentOf(agent);
        if (parent)
            children.set(parent, [...(children.get(parent) ?? []), agent]);
        else
            roots.push(agent);
    }
    const rank = (n: AgentNode) => pinOrder.get(n.agent.handle) ?? pins.length;
    const node = (agent: LedgerAgent): AgentNode => ({ agent, children: (children.get(agent.handle) ?? []).map(node)
            .sort((a, b) => rank(a) - rank(b) || byName(a, b)) });
    const assistantAgent = assistant ? roots.find(agent => agent.handle === assistant) ?? null : null;
    const groups = new Map<string, AgentNode[]>();
    const privateChats: AgentNode[] = [];
    for (const agent of roots) {
        if (agent === assistantAgent || pinOrder.has(agent.handle))
            continue;
        if (agent.incognito) {
            privateChats.push({ agent, children: [] });
            continue;
        }
        const device = agent.machine || "Other";
        groups.set(device, [...(groups.get(device) ?? []), node(agent)]);
    }
    return {
        assistant: assistantAgent ? node(assistantAgent) : null,
        pinned: roots.filter(a => a !== assistantAgent && !a.incognito && pinOrder.has(a.handle)).map(node).sort((a, b) => rank(a) - rank(b)),
        private: privateChats.sort((a, b) => String(b.agent.registered_at ?? "").localeCompare(String(a.agent.registered_at ?? ""))),
        groups: [...groups].map(([device, nodes]) => ({ device, nodes: nodes.sort(byName) }))
            .sort((a, b) => a.device.localeCompare(b.device)),
    };
}
export function pinnedAgents(pins: string[], people: LedgerAgent[], assistant: string | null, matches: ((agent: LedgerAgent) => boolean) | null): LedgerAgent[] {
    return pins.flatMap(handle => {
        const agent = people.find(item => item.handle === handle);
        return agent && !agent.incognito && agent.handle !== assistant && (!matches || matches(agent)) ? [agent] : [];
    });
}
export type UnreadMail = {
    id: number;
    from_handle: string;
};
export function unreadCounts(mail: UnreadMail[], read: Record<string, number>, open: string | null): Map<string, number> {
    const counts = new Map<string, number>();
    for (const { id, from_handle: from } of mail)
        if (from !== open && id > (read[`dm:${from}`] ?? 0))
            counts.set(from, (counts.get(from) ?? 0) + 1);
    return counts;
}
export function nodeUnread(node: AgentNode, counts: Map<string, number>, folded: boolean): number {
    const own = counts.get(node.agent.handle) ?? 0;
    return folded ? node.children.reduce((sum, child) => sum + nodeUnread(child, counts, true), own) : own;
}
export function messageSnippet(body: string, query: string, length = 120): string {
    const text = body.replace(/\s+/g, " ").trim(), lower = text.toLowerCase();
    const words = (query.replace(/(?:^|\s)(from|in|before|after):("[^"]+"|\S+)/gi, " ").match(/"[^"]+"|\S+/g) ?? []).map(word => word.replace(/^"|"$/g, "").toLowerCase());
    const found = words.map(word => lower.indexOf(word)).filter(at => at >= 0);
    const at = found.length ? Math.min(...found) : 0, start = at > 30 ? at - 30 : 0;
    const part = text.slice(start, start + length);
    return `${start > 0 ? "…" : ""}${part}${start + length < text.length ? "…" : ""}`;
}
