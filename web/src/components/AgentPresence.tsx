import type { LedgerAgent } from "../api";
import { useEffect, useState } from "react";
export function usePresenceClock(active = true) {
    const [now, tick] = useState(Date.now);
    useEffect(() => {
        if (!active)
            return;
        tick(Date.now());
        const timer = setInterval(() => tick(Date.now()), 15000);
        return () => clearInterval(timer);
    }, [active]);
    return now;
}
export function isAgentRunning(agent?: LedgerAgent, now = Date.now()) {
    return !!(agent?.running && agent.runtime_seen_at && Date.parse(agent.runtime_seen_at) > now - 90000);
}
export function agentRowNote(agent?: LedgerAgent, now = Date.now()): "Ended" | "not reporting" | null {
    if (!agent?.runtime_seen_at || agent.incognito || agent.external)
        return null;
    if (Date.parse(agent.runtime_seen_at) <= now - 90000)
        return "not reporting";
    return agent.running ? null : "Ended";
}
export default function AgentPresence({ agent }: {
    agent?: LedgerAgent;
}) {
    return isAgentRunning(agent) ? <span className="agent-presence" role="img" aria-label="Running" title="Running"/> : null;
}
