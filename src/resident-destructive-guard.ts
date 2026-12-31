import type { DB } from "./db.js";
import type { ResidentProfile, ResidentRequest } from "./resident-store.js";
import { isResidentOwnerRequest, unreadResidentOwnerRequests } from "./resident-wake-work.js";
export const RECENT_MS = 90000;
export type DestructiveCheck = {
    allowed: boolean;
    since: number | null;
    unread: {
        request_id: number;
        created_at: string;
    }[];
    recent: {
        request_id: number;
        created_at: string;
        age_s: number;
    }[];
    summary: string;
};
const ms = (iso: string) => Date.parse(iso.endsWith("Z") ? iso : iso + "Z");
export function confirmDestructive(db: DB, p: ResidentProfile, since: number | null, now = Date.now()): DestructiveCheck {
    const after = since ?? 0;
    const created = db.prepare("SELECT * FROM resident_requests WHERE id=?");
    const unread = unreadResidentOwnerRequests(db, p, Number.MAX_SAFE_INTEGER).filter(r => r.id > after)
        .map(r => ({ request_id: r.id, created_at: String((created.get(r.id) as ResidentRequest).created_at) }));
    const recent = (db.prepare("SELECT * FROM resident_requests WHERE id>? AND created_at>=? ORDER BY id")
        .all(after, new Date(now - RECENT_MS).toISOString().replace(/\.\d{3}Z$/, "")) as ResidentRequest[])
        .filter(r => isResidentOwnerRequest(r, p) && now - ms(r.created_at) < RECENT_MS)
        .map(r => ({ request_id: r.id, created_at: r.created_at, age_s: Math.max(0, Math.round((now - ms(r.created_at)) / 1000)) }));
    const allowed = !unread.length && !recent.length;
    const parts: string[] = [];
    if (unread.length)
        parts.push(`Owner has ${unread.length} unread request(s) (${unread.map(r => r.request_id).join(", ")})`);
    if (recent.length)
        parts.push(`Owner wrote ${recent.length} request(s) in the last ${RECENT_MS / 1000} s (${recent.map(r => `${r.request_id}, ${r.age_s} s ago`).join("; ")})`);
    return { allowed, since, unread, recent,
        summary: allowed ? `Clear: no unread owner request${since ? ` newer than ${since}` : ""} and none in the last ${RECENT_MS / 1000} s.`
            : `Refused: ${parts.join("; ")}. Read your inbox (resident-agent inbox), then check again before deleting anything.` };
}
