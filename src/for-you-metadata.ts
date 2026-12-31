import type { DB } from "./db.js";
export function forYouTheme(value: unknown): string | null {
    if (value === undefined || value === null || value === "")
        return null;
    if (typeof value !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) || Array.from(value).length > 80)
        throw Error("theme: one line, at most 80 characters.");
    return value.trim() || null;
}
export function forYouResurfaceAt(value: unknown): number | null {
    if (value === undefined || value === null)
        return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))
        throw Error("resurface_at: an ISO timestamp with timezone, or null.");
    const [year, month, day, hour, minute, second] = value.slice(0, 19).split(/[-T:]/).map(Number);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59)
        throw Error("resurface_at: a valid ISO timestamp with timezone, or null.");
    return Date.parse(value);
}
export function pinnedForYouTheme(db: DB, handle: string): string | null {
    const tables = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('users','owner_agent_pins','owner_agent_notes')").get() as {
        n: number;
    };
    if (tables.n !== 3)
        return null;
    const owners = db.prepare("SELECT id FROM users LIMIT 2").all() as {
        id: number;
    }[];
    if (owners.length !== 1)
        return null;
    const row = db.prepare(`SELECT n.note FROM owner_agent_pins p JOIN owner_agent_notes n ON n.user_id=p.user_id AND n.handle=p.handle
    WHERE p.user_id=? AND p.handle=?`).get(owners[0].id, handle) as {
        note: string;
    } | undefined;
    try {
        return forYouTheme(row?.note);
    }
    catch {
        return null;
    }
}
