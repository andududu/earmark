import type { DB } from "./db.js";
export const ACTION_CLASSES = ["research", "draft", "build", "measure", "propose"] as const;
export const MAX_OUTCOMES = 200;
export type ObjectiveFields = {
    action_class: string | null;
    parent_id: number | null;
    metric_name: string | null;
    metric_how: string | null;
    metric_direction: string | null;
    metric_source: string | null;
    metric_baseline: number | null;
    metric_target: number | null;
    metric_current: number | null;
    metric_current_at: string | null;
    review_at: string | null;
    review_extensions: number;
};
const columns: Record<keyof ObjectiveFields, string> = {
    action_class: "TEXT", parent_id: "INTEGER", metric_name: "TEXT", metric_how: "TEXT",
    metric_direction: "TEXT", metric_source: "TEXT", metric_baseline: "REAL", metric_target: "REAL",
    metric_current: "REAL", metric_current_at: "TEXT", review_at: "TEXT", review_extensions: "INTEGER NOT NULL DEFAULT 0",
};
export function ensureObjectiveRecords(db: DB): void {
    const existing = new Set((db.prepare("PRAGMA table_info(lead_objectives)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const [name, type] of Object.entries(columns))
        if (!existing.has(name)) {
            try {
                db.exec(`ALTER TABLE lead_objectives ADD COLUMN ${name} ${type}`);
            }
            catch (error) {
                if (!(db.prepare("PRAGMA table_info(lead_objectives)").all() as {
                    name: string;
                }[]).some(c => c.name === name))
                    throw error;
            }
        }
    db.exec(`CREATE TABLE IF NOT EXISTS objective_outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, objective_id INTEGER NOT NULL, handle TEXT NOT NULL,
    request_id TEXT NOT NULL, title TEXT NOT NULL, parent_title TEXT, action_class TEXT,
    metric_name TEXT, metric_how TEXT, metric_direction TEXT, metric_source TEXT,
    metric_baseline REAL, metric_target REAL, metric_before REAL, metric_after REAL,
    review_at TEXT, shipped INTEGER NOT NULL CHECK (shipped IN (0,1)),
    verdict TEXT NOT NULL CHECK (verdict IN ('kept','dropped','extended','lapsed')),
    effect TEXT, lesson TEXT, evidence_kind TEXT NOT NULL, evidence_ref TEXT,
    evidence_author TEXT, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL,
    UNIQUE(handle, request_id));
    CREATE INDEX IF NOT EXISTS objective_outcomes_handle ON objective_outcomes(handle, recorded_at, id)`);
}
export const line = (v: unknown, max: number): string => typeof v === "string"
    ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const reading = (v: unknown): boolean => v === "unknown" || finite(v);
export function reviewDate(value: unknown, now: string): string {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw new Error("review_at must be an ISO UTC date");
    const date = new Date(value).toISOString();
    if (date.slice(0, 10) !== value.slice(0, 10))
        throw new Error("review_at must be a real date");
    const gap = Date.parse(date) - Date.parse(now);
    if (gap < 86400000 || gap > 60 * 86400000)
        throw new Error("review_at must be 1 to 60 days from now");
    return date;
}
export const RECORD_FIELDS = ["metric", "metric_current", "review_at", "parent_id", "action_class"];
export function enrolled(db: DB, handle: string): {
    mode: string;
} | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='loop_leads'").get())
        return;
    return db.prepare("SELECT mode FROM loop_leads WHERE handle=? AND mode!='off' AND stage IN ('dry','live')").get(handle) as {
        mode: string;
    } | undefined;
}
export function validateParent(db: DB, handle: string, id: number, parent: unknown): void {
    if (parent !== null && (!Number.isSafeInteger(parent) || Number(parent) <= 0))
        throw new Error("parent_id must be an objective id or null");
    const rows = db.prepare("SELECT id,parent_id FROM lead_objectives WHERE handle=?").all(handle) as {
        id: number;
        parent_id: number | null;
    }[];
    const tree = new Map(rows.map(r => [r.id, r.parent_id]));
    if (parent !== null && !tree.has(Number(parent)))
        throw new Error("parent_id must belong to this lead");
    tree.set(id, parent as number | null);
    for (const start of tree.keys()) {
        let at: number | null = start, depth = 0;
        const seen = new Set<number>();
        while (at !== null && tree.has(at)) {
            if (seen.has(at))
                throw new Error("parent_id cannot create a cycle");
            seen.add(at);
            at = tree.get(at) ?? null;
            if (at !== null && ++depth > 2)
                throw new Error("objective nesting is at most two levels below a root");
        }
    }
}
export function newObjectiveFields(db: DB, handle: string, b: Record<string, unknown>, now: string): ObjectiveFields {
    const fields: ObjectiveFields = { action_class: null, parent_id: null, metric_name: null, metric_how: null,
        metric_direction: null, metric_source: null, metric_baseline: null, metric_target: null,
        metric_current: null, metric_current_at: null, review_at: null, review_extensions: 0 };
    if (!RECORD_FIELDS.some(k => k in b))
        return fields;
    const lead = enrolled(db, handle);
    if (!lead)
        throw new Error("objective records require an enrolled lead at stage dry or live");
    if (typeof b.action_class !== "string" || !(ACTION_CLASSES as readonly string[]).includes(b.action_class))
        throw new Error(`action_class is required: ${ACTION_CLASSES.join(", ")}`);
    if (lead.mode === "propose" && b.action_class !== "propose")
        throw new Error("propose-mode leads may only record propose objectives");
    fields.action_class = b.action_class;
    if (b.parent_id !== undefined) {
        validateParent(db, handle, -1, b.parent_id);
        fields.parent_id = b.parent_id as number | null;
    }
    if (b.metric !== undefined) {
        const m = b.metric as Record<string, unknown> | null;
        if (!m || typeof m !== "object" || Array.isArray(m) || !line(m.name, 60) || !line(m.how, 200) ||
            (typeof m.direction !== "string" || !["up", "down"].includes(m.direction)) || !finite(m.target) || m.source !== "self")
            throw new Error("metric requires name, how, direction up/down, finite target and source self (lead-reported)");
        if (m.baseline !== undefined && !reading(m.baseline))
            throw new Error("metric baseline must be finite or unknown");
        if (m.current !== undefined && !reading(m.current))
            throw new Error("metric current must be finite or unknown");
        fields.metric_name = line(m.name, 60);
        fields.metric_how = line(m.how, 200);
        fields.metric_direction = String(m.direction);
        fields.metric_source = "self";
        fields.metric_target = m.target;
        fields.metric_baseline = finite(m.baseline) ? m.baseline : null;
        fields.metric_current = finite(m.current) ? m.current : null;
        fields.metric_current_at = m.current === undefined ? null : now;
        fields.review_at = new Date(Date.parse(now) + 14 * 86400000).toISOString();
    }
    if (b.metric_current !== undefined)
        throw new Error("use metric.current on create");
    if (b.review_at !== undefined)
        fields.review_at = reviewDate(b.review_at, now);
    return fields;
}
