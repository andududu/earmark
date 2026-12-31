import type { StatsReport } from "./api";
export class StatsShapeError extends Error {
    constructor() { super("The hub sent stats in a shape this page doesn't know. Refresh to load the current dashboard."); }
}
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const USAGE = ["cost", "tokens", "input", "output", "cache_read", "cache_write", "sessions"] as const;
const usage = (v: unknown) => obj(v) && USAGE.every(k => num(v[k]));
const str = (v: unknown) => typeof v === "string";
const strOrNull = (v: unknown) => v === null || typeof v === "string";
export function parseStatsReport(v: unknown): StatsReport {
    const ok = obj(v) && num(v.days) && num(v.tz) && str(v.from) && str(v.to) && str(v.generated_at) && Number.isFinite(Date.parse(v.generated_at as string))
        && obj(v.glance) && usage(v.glance.today) && usage(v.glance.week) && usage(v.glance.month)
        && usage(v.totals) && usage(v.unregistered)
        && Array.isArray(v.by_day) && v.by_day.every(d => obj(d) && str(d.day) && num(d.cost) && num(d.tokens)
        && obj(d.by_harness) && Object.values(d.by_harness).every(num))
        && Array.isArray(v.by_agent) && v.by_agent.every(a => usage(a) && str(a.handle) && str(a.name) && strOrNull(a.machine) && strOrNull(a.harness))
        && (["by_harness", "by_model", "by_device", "by_project"] as const).every(k => Array.isArray(v[k])
            && (v[k] as unknown[]).every(r => usage(r) && str((r as Record<string, unknown>).key) && str((r as Record<string, unknown>).label)));
    const extras = ok && (v.other_agents === undefined || (usage(v.other_agents) && num((v.other_agents as Record<string, unknown>).agents)))
        && (v.refreshing === undefined || typeof v.refreshing === "boolean")
        && (v.refresh_error === undefined || typeof v.refresh_error === "boolean")
        && (v.unpriced === undefined || (Array.isArray(v.unpriced) && v.unpriced.every(u => obj(u) && str(u.model) && num(u.tokens) && num(u.sessions))));
    if (!ok || !extras)
        throw new StatsShapeError();
    return v as unknown as StatsReport;
}
