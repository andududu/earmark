import type { Hono } from "hono";
import type { DB } from "./db.js";
import { sensitiveForYou } from "./for-you.js";
import { forYouTheme, forYouResurfaceAt } from "./for-you-metadata.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type InternalActorAuth } from "./trusted-internal-actor.js";
const BASE = "/api/v1/ledger/for-you/owed";
const HOUR = 3600000;
type Row = Record<string, any>;
export function ensureForYouOwedSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS for_you_owed_items (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, theme TEXT,
    state TEXT NOT NULL CHECK (state IN ('waiting','needs_you','fyi')),
    owner TEXT NOT NULL, resurface_at INTEGER NOT NULL, source_message_id INTEGER,
    created_at INTEGER NOT NULL, resolved_at INTEGER, created_by TEXT NOT NULL, resolved_by TEXT, actor_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_for_you_owed_due ON for_you_owed_items(resolved_at,resurface_at)`);
}
type OwedItem = {
    kind: "card" | "commitment";
    id: number;
    title: string;
    state: "needs_you" | "waiting" | "fyi";
    owner: string;
    since: string;
    link: string;
};
export function forYouOwed(db: DB, cap = 5, now = Date.now(), themes = true) {
    const candidates: {
        theme: string;
        item: OwedItem;
        protected: boolean;
        at: number;
    }[] = [];
    const cards = db.prepare("SELECT * FROM for_you_questions WHERE state IN ('open','answered','applied')").all() as Row[];
    for (const q of cards) {
        const at = q.state === "open" ? q.asked_at ?? q.created_at : q.state === "answered" ? q.answered_at : q.applied_at;
        const due = q.state === "open" || (at !== null && at !== undefined && now - at > (q.state === "answered" ? 4 : 24) * HOUR) ||
            (q.resurface_at !== null && q.resurface_at !== undefined && q.resurface_at <= now);
        if (!due)
            continue;
        const since = at ?? q.asked_at ?? q.created_at;
        candidates.push({ theme: themes && q.theme ? q.theme : "Other", protected: sensitiveForYou(q), at: since,
            item: { kind: "card", id: q.id, title: q.question, state: q.state === "open" ? "needs_you" : "waiting",
                owner: q.asker, since: new Date(since).toISOString(), link: `#for-you?id=${q.id}` } });
    }
    for (const r of db.prepare("SELECT * FROM for_you_owed_items WHERE resolved_at IS NULL AND resurface_at<=?").all(now) as Row[]) {
        candidates.push({ theme: themes && r.theme ? r.theme : "Other", protected: false, at: r.created_at,
            item: { kind: "commitment", id: r.id, title: r.title, state: r.state, owner: r.owner, since: new Date(r.created_at).toISOString(),
                link: r.source_message_id ? `#channels?message=${r.source_message_id}` : "#for-you" } });
    }
    candidates.sort((a, b) => Number(b.item.state === "needs_you") - Number(a.item.state === "needs_you") || a.at - b.at ||
        a.item.kind.localeCompare(b.item.kind) || a.item.id - b.item.id);
    const groups: {
        theme: string;
        items: OwedItem[];
    }[] = [], byTheme = new Map<string, OwedItem[]>();
    const omitted: typeof candidates = [];
    candidates.forEach((r, i) => {
        if (i >= cap && !r.protected) {
            omitted.push(r);
            return;
        }
        let items = byTheme.get(r.theme);
        if (!items) {
            items = [];
            byTheme.set(r.theme, items);
            groups.push({ theme: r.theme, items });
        }
        items.push(r.item);
    });
    return { groups, more: omitted.length, oldest_more_at: omitted.length ? new Date(Math.min(...omitted.map(r => r.at))).toISOString() : null };
}
export function mountForYouOwed(app: Hono, db: DB, deps: {
    enabled: () => boolean;
    themes: () => boolean;
    owner: (c: any) => boolean;
    resident: (c: any) => boolean;
    residentHandle: () => string;
    auth: (c: any) => InternalActorAuth;
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
}): void {
    ensureForYouOwedSchema(db);
    const off = (c: any) => c.json({ error: "Not found." }, 404);
    app.get(BASE, c => {
        if (!deps.enabled())
            return off(c);
        if (!deps.owner(c) && !deps.resident(c))
            return c.json({ error: "Owner or Resident's bound resident session required." }, 403);
        c.header("Cache-Control", "private, no-store");
        const cap = Number(c.req.query("cap") ?? 5);
        if (!Number.isSafeInteger(cap) || cap < 1 || cap > 100)
            return c.json({ error: "cap: a whole number from 1 to 100." }, 400);
        return c.json(forYouOwed(db, cap, Date.now(), deps.themes()));
    });
    for (const resolving of [false, true])
        app.post(resolving ? `${BASE}/items/:id/resolve` : `${BASE}/items`, async (c) => {
            if (!deps.enabled())
                return off(c);
            c.header("Cache-Control", "private, no-store");
            const b = await c.req.json().catch(() => null);
            if (!b || typeof b !== "object" || Array.isArray(b))
                return c.json({ error: "Send a JSON object." }, 400);
            const claimed = "from" in b || "session" in b;
            const qualified = resolveTrustedInternalActor(db, deps.auth(c), deps.ownDevices(), { from: b.from, session: b.session }, deps.systemSenders());
            const actor = claimed && qualified.ok ? qualified.actor : null;
            if (claimed ? !actor : !deps.resident(c))
                return c.json({ error: "Resident's bound resident session or a qualified internal actor required." }, 403);
            const allowed = resolving ? ["from", "session"] : ["from", "session", "title", "theme", "state", "owner", "resurface_at", "source_message_id"];
            if (Object.keys(b).some(k => !allowed.includes(k)))
                return c.json({ error: "Unknown owed-item field." }, 400);
            let title = "", theme: string | null = null, at: number | null = null;
            if (!resolving) {
                try {
                    theme = forYouTheme(b.theme);
                    at = forYouResurfaceAt(b.resurface_at);
                }
                catch (e) {
                    return c.json({ error: (e as Error).message }, 400);
                }
                if (typeof b.title !== "string" || !b.title.trim() || Array.from(b.title).length > 200 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(b.title))
                    return c.json({ error: "title: one line, 1–200 characters." }, 400);
                title = b.title.trim();
                if (!["waiting", "needs_you", "fyi"].includes(b.state) || at === null)
                    return c.json({ error: "Send state waiting, needs_you or fyi and resurface_at." }, 400);
                if (typeof b.owner !== "string" || !db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND external=0").get(b.owner))
                    return c.json({ error: "owner: a registered internal agent handle." }, 400);
                if (b.source_message_id !== undefined && b.source_message_id !== null && (!Number.isSafeInteger(b.source_message_id) || b.source_message_id < 1 ||
                    !db.prepare("SELECT 1 FROM ledger_messages WHERE id=?").get(b.source_message_id)))
                    return c.json({ error: "source_message_id: an existing ledger message id." }, 400);
            }
            return db.transaction(() => {
                if (!deps.enabled())
                    return off(c);
                if (actor ? !recheckTrustedInternalActor(db, () => deps.auth(c), deps.ownDevices, actor, deps.systemSenders).ok : !deps.resident(c))
                    return c.json({ error: "The acting agent's binding or authorization changed." }, 403);
                const by = actor?.handle ?? deps.residentHandle();
                if (resolving) {
                    const id = Number(c.req.param("id"));
                    if (!Number.isSafeInteger(id) || id < 1 || !db.prepare("SELECT 1 FROM for_you_owed_items WHERE id=?").get(id))
                        return c.json({ error: "No such owed item." }, 404);
                    db.prepare("UPDATE for_you_owed_items SET resolved_at=?,resolved_by=? WHERE id=? AND resolved_at IS NULL").run(Date.now(), by, id);
                    return c.json({ ok: true, id, resolved: true });
                }
                const result = db.prepare(`INSERT INTO for_you_owed_items(title,theme,state,owner,resurface_at,source_message_id,created_at,created_by,actor_json)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(title, theme, b.state, b.owner, at, b.source_message_id ?? null, Date.now(), by, JSON.stringify(actor ?? { kind: "resident", handle: by }));
                return c.json({ ok: true, id: Number(result.lastInsertRowid) }, 201);
            }).immediate();
        });
}
