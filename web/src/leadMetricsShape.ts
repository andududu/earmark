import type { LeadMetrics } from "./api";
export class LeadMetricsShapeError extends Error {
    constructor() { super("The hub sent lead metrics in a shape this page doesn't know."); }
}
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown) => typeof v === "string";
export function parseLeadMetrics(v: unknown): LeadMetrics {
    const ok = obj(v) && num(v.days) && obj(v.helpers) && ["launches", "tasks", "median", "max", "five_plus", "other_leads"].every(k => num((v.helpers as Record<string, unknown>)[k]))
        && Array.isArray(v.helpers.leads) && v.helpers.leads.every(l => obj(l) && str(l.handle) && ["launches", "tasks", "max", "five_plus"].every(k => num(l[k])))
        && obj(v.idle) && num(v.idle.minutes) && num(v.idle.passes) && (v.idle.since === null || str(v.idle.since))
        && Array.isArray(v.idle.leads) && v.idle.leads.every(l => obj(l) && str(l.handle) && num(l.minutes))
        && Array.isArray(v.corrections) && v.corrections.every(c => obj(c) && str(c.week) && num(c.count));
    if (!ok)
        throw new LeadMetricsShapeError();
    return v as unknown as LeadMetrics;
}
