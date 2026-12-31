import type { LedgerAgent } from "../api";
export function agentProjectLabel(agent?: Pick<LedgerAgent, "project" | "external" | "incognito">, project?: string | null): string {
    if (agent?.incognito)
        return "Private";
    if (agent?.external)
        return "Guest";
    return (agent ? agent.project : project)?.trim() || "";
}
