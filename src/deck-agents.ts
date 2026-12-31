import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { agentPins, ensureAgentPinsSchema } from "./agent-pins.js";
import { agentPresence } from "./agent-presence.js";
export const DECK_AGENTS_API = "/api/v1/ledger/deck/agents";
export const DECK_AGENTS_DEFAULT = 12;
export const DECK_AGENTS_MAX = 40;
export const RECENT_CHAT_DAYS = 14;
export interface DeckAgent {
    handle: string;
    name: string;
    machine: string | null;
    harness: string | null;
    pinned: boolean;
    last_active: string | null;
    busy: boolean;
    running: boolean;
    awaiting_siteowner: boolean;
    heat: number;
}
const ROW_SQL = `SELECT a.handle, a.display_name, a.machine, a.harness, a.session_uuid, a.last_seen, COALESCE(a.external,0) external,
    s.harness session_harness, s.last_at
  FROM ledger_agents a
  LEFT JOIN sessions s ON s.id = (
    SELECT matched.id FROM sessions matched
    WHERE matched.session_uuid = a.session_uuid
      AND matched.machine_id = (SELECT id FROM machines WHERE name = a.machine)
      AND (a.harness IS NULL OR matched.harness = a.harness)
    ORDER BY matched.last_at DESC, matched.id LIMIT 1)
  WHERE a.handle = ?
    AND NOT EXISTS (SELECT 1 FROM ignored_sessions i WHERE i.machine=a.machine AND i.session_uuid=a.session_uuid)`;
export const RECENT_CHATS_SQL = `SELECT m.to_addr handle, MAX(m.id) last_id, MAX(m.ts) last_ts
  FROM ledger_messages m INDEXED BY idx_ledger_messages_from_ts
  WHERE m.from_handle='human' AND m.ts >= ? AND m.ts <= ?
    AND m.body NOT LIKE 'Owner nudged you:%'
  GROUP BY m.to_addr, substr(m.ts,1,10), CAST(substr(m.ts,12,2) AS INTEGER)/6
  ORDER BY last_id DESC`;
export function conversationHeat(periods: readonly string[], now: number): {
    score: number;
    heat: number;
} {
    const hour = 3600000;
    const clock = Math.floor(now / (15 * 60000)) * 15 * 60000;
    const ages = periods.map(t => Math.max(0, (clock - Date.parse(t)) / hour)).filter(Number.isFinite);
    if (!ages.length)
        return { score: 0, heat: 0 };
    const age = Math.min(...ages);
    const recency = age < 6 ? 8 : age < 24 ? 6 : age < 72 ? 4 : age < 168 ? 2 : 1;
    const returns = Math.min(6, ages.reduce((sum, h) => sum + 2 ** (-h / 72), 0));
    const score = Math.round(recency + returns);
    return { score, heat: score >= 10 ? 3 : score >= 6 ? 2 : 1 };
}
function residentHandle(db: DB): string | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return null;
    const row = db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string | null;
    } | undefined;
    return row?.handle ?? null;
}
export function forYouCounts(db: DB): {
    open: number;
    urgent: number;
} {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return { open: 0, urgent: 0 };
    const row = db.prepare("SELECT COUNT(*) open, COALESCE(SUM(urgent),0) urgent FROM for_you_questions WHERE state='open'").get() as {
        open: number;
        urgent: number;
    };
    return { open: row.open, urgent: row.urgent };
}
export interface DeckList {
    pins: string[];
    agents: DeckAgent[];
    assistant: DeckAgent | null;
    for_you: {
        open: number;
        urgent: number;
    };
    owner_last_id: number;
}
export function deckAgents(db: DB, limit = DECK_AGENTS_DEFAULT, now = Date.now()): DeckList {
    const users = db.prepare("SELECT id FROM users LIMIT 2").all() as {
        id: number;
    }[];
    const pins = users.length === 1 ? agentPins(db, users[0].id) : [];
    const guestTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='access_tokens'").get();
    const isGuest = guestTable ? db.prepare("SELECT 1 FROM access_tokens WHERE agent_handle=? LIMIT 1") : null;
    const row = db.prepare(ROW_SQL);
    const lastToOwner = db.prepare("SELECT COALESCE(MAX(id),0) id FROM ledger_messages WHERE from_handle=? AND to_addr='human' AND topic!='status'");
    const lastFromOwner = db.prepare("SELECT COALESCE(MAX(id),0) id FROM ledger_messages WHERE from_handle='human' AND to_addr=?");
    const since = new Date(now - RECENT_CHAT_DAYS * 86400000).toISOString();
    const chats = db.prepare(RECENT_CHATS_SQL).all(since, new Date(now).toISOString()) as {
        handle: string;
        last_id: number;
        last_ts: string;
    }[];
    const chatOf = new Map<string, (typeof chats)[number]>();
    const periods = new Map<string, string[]>();
    for (const c of chats) {
        if (!chatOf.has(c.handle))
            chatOf.set(c.handle, c);
        periods.set(c.handle, [...(periods.get(c.handle) ?? []), c.last_ts]);
    }
    const load = (handle: string) => {
        const r = row.get(handle) as Record<string, any> | undefined;
        if (!r || r.external !== 0 || isGuest?.get(handle))
            return null;
        return r;
    };
    const resident = residentHandle(db);
    const assistantRow = resident ? load(resident) : null;
    const pinnedRows = pins.filter(h => h !== resident).map(load).filter((r): r is Record<string, any> => !!r);
    const pinSet = new Set(pins);
    const want = Math.max(limit, pinnedRows.length);
    const updateTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_updates'").get();
    const latestUpdate = updateTable ? db.prepare(`SELECT MAX(created_at) at FROM for_you_updates
    WHERE sender=? AND state='unseen' AND routine=0 AND corrects IS NULL AND created_at>=? AND created_at<=?`) : null;
    const latestReply = db.prepare(`SELECT ts FROM ledger_messages
    WHERE from_handle=? AND to_addr='human' AND topic!='status' ORDER BY id DESC LIMIT 1`);
    const candidates = new Map(pinnedRows.map(r => [r.handle, r]));
    for (const handle of chatOf.keys()) {
        if (handle === resident || candidates.has(handle))
            continue;
        const r = load(handle);
        if (r)
            candidates.set(handle, r);
    }
    const removed = new Map<string, string>();
    if (users.length === 1) {
        const seen = new Set<string>();
        for (const c of db.prepare(`SELECT handle,action,at FROM owner_agent_pin_changes
      WHERE user_id=? AND action IN ('add','remove') AND at<=? ORDER BY id DESC`)
            .all(users[0].id, new Date(now).toISOString()) as {
            handle: string;
            action: string;
            at: string;
        }[]) {
            if (!seen.has(c.handle) && c.action === 'remove')
                removed.set(c.handle, c.at);
            seen.add(c.handle);
        }
    }
    const rank = new Map<string, {
        score: number;
        heat: number;
    }>();
    const clock = Math.floor(now / 900000) * 900000;
    for (const handle of candidates.keys()) {
        const lastChat = chatOf.get(handle)?.last_ts;
        if (!pinSet.has(handle) && removed.has(handle) && (!lastChat || removed.get(handle)! > lastChat)) {
            rank.set(handle, { score: -1, heat: 0 });
            continue;
        }
        const affinity = conversationHeat(periods.get(handle) ?? [], now);
        const awaiting = (lastToOwner.get(handle) as {
            id: number;
        }).id > (lastFromOwner.get(handle) as {
            id: number;
        }).id;
        const reply = awaiting ? Date.parse((latestReply.get(handle) as {
            ts: string;
        } | undefined)?.ts ?? '') : NaN;
        const update = (latestUpdate?.get(handle, now - 86400000, now) as {
            at: number | null;
        } | undefined)?.at;
        const fresh = Math.max(Number.isFinite(reply) ? reply : 0, update ?? 0);
        const age = Math.max(0, clock - fresh);
        const boost = fresh > 0 && fresh <= now && age < 86400000 ? (age < 21600000 ? 3 : 1) : 0;
        rank.set(handle, { score: affinity.score + boost, heat: affinity.heat });
    }
    const pinIndex = new Map(pins.map((h, i) => [h, i]));
    const ranked = [...candidates.values()].sort((a, b) => rank.get(b.handle)!.score - rank.get(a.handle)!.score ||
        (chatOf.get(b.handle)?.last_id ?? 0) - (chatOf.get(a.handle)?.last_id ?? 0) ||
        (pinIndex.get(a.handle) ?? Infinity) - (pinIndex.get(b.handle) ?? Infinity) ||
        a.handle.localeCompare(b.handle));
    const selected = new Set(pinnedRows.map(r => r.handle));
    for (const r of ranked) {
        if (selected.size >= want)
            break;
        selected.add(r.handle);
    }
    const rows = ranked.filter(r => selected.has(r.handle));
    const present = agentPresence(db, assistantRow ? [...rows, assistantRow] : rows, now) as Record<string, any>[];
    const view = (r: Record<string, any>): DeckAgent => ({
        handle: r.handle,
        name: r.display_name || r.handle,
        machine: r.machine ?? null,
        harness: r.session_harness || r.harness || null,
        pinned: pinSet.has(r.handle),
        last_active: chatOf.get(r.handle)?.last_ts ?? null,
        running: !!r.running,
        busy: !!r.running && r.runtime_state === "running",
        heat: rank.get(r.handle)?.heat ?? conversationHeat(periods.get(r.handle) ?? [], now).heat,
        awaiting_siteowner: (lastToOwner.get(r.handle) as {
            id: number;
        }).id > (lastFromOwner.get(r.handle) as {
            id: number;
        }).id,
    });
    const listed = assistantRow ? [...rows, assistantRow] : rows;
    return {
        pins: pinnedRows.map(r => r.handle),
        agents: present.slice(0, rows.length).map(view),
        assistant: assistantRow ? view(present[rows.length]) : null,
        for_you: forYouCounts(db),
        owner_last_id: Math.max(0, ...listed.map(r => chatOf.get(r.handle)?.last_id ?? 0)),
    };
}
export function deckRevision(list: DeckList): string {
    const draw = (a: DeckAgent) => [a.handle, a.name, a.pinned, a.busy, a.running, a.awaiting_siteowner, a.heat];
    return createHash("sha256").update(JSON.stringify([list.pins, list.agents.map(draw), list.assistant && draw(list.assistant), list.for_you, list.owner_last_id]))
        .digest("hex").slice(0, 16);
}
export function mountDeckAgents(app: Hono, db: DB, options: {
    authMachine: (c: any) => {
        ok: boolean;
        machine: string | null;
    };
    ownDevices: () => readonly string[];
}): void {
    ensureAgentPinsSchema(db);
    app.get(DECK_AGENTS_API, c => {
        c.header("Cache-Control", "no-store");
        const caller = options.authMachine(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "Use this device's machine token." }, 401);
        const own = options.ownDevices().map(m => m.toLowerCase());
        if (!own.includes(caller.machine.toLowerCase()))
            return c.json({ error: "Only Owner's own devices read the deck list." }, 403);
        const raw = c.req.query("limit");
        const limit = raw === undefined ? DECK_AGENTS_DEFAULT : Number(raw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > DECK_AGENTS_MAX)
            return c.json({ error: `Send limit 1-${DECK_AGENTS_MAX}.` }, 400);
        const list = deckAgents(db, limit);
        const revision = deckRevision(list);
        if (c.req.query("since") === revision)
            return c.json({ revision, unchanged: true });
        return c.json({ revision, ...list });
    });
}
