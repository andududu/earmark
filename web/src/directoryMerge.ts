import type { LedgerAgent } from "./api";
export function mergeDirectory(current: LedgerAgent[], all: LedgerAgent[] | undefined | null): LedgerAgent[] {
    if (!Array.isArray(current) || !Array.isArray(all))
        return current;
    const seen = new Set(current.map(agent => agent.handle));
    return [...current, ...all.filter(agent => !agent.incognito && !seen.has(agent.handle))];
}
