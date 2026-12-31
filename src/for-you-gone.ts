import type { DB } from "./db.js";
export const GONE_QUIET_MS = 20 * 60000;
const INVENTORY_FRESH_MS = 15 * 60000;
const FLAG_LIMIT = 20;
export type GoneReason = "retired" | "no_pane";
export type GoneCard = {
    id: number;
    asker: string;
    machine: string;
    session_uuid: string;
    reason: string;
    answered_at: number | null;
    gone: GoneReason;
};
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export function ensureGoneSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS for_you_gone_flags (
    question_id INTEGER NOT NULL, session_uuid TEXT NOT NULL, asker TEXT NOT NULL, gone TEXT NOT NULL,
    flagged_at INTEGER NOT NULL, message_id INTEGER, PRIMARY KEY (question_id, session_uuid));`);
}
export function askerLiveness(db: DB, now: number): (machine: string, session: string | null, asker?: string) => GoneReason | null {
    const inventories = new Map<string, unknown[] | null>();
    const panes = (machine: string): unknown[] | null => {
        const key = machine.toLowerCase();
        if (!inventories.has(key)) {
            const row = tableExists(db, "tmux_inventory") ? db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
                panes_json: string;
                updated_at: string;
            } | undefined : undefined;
            let list: unknown = null;
            if (row && now - Date.parse(row.updated_at) <= INVENTORY_FRESH_MS)
                try {
                    list = JSON.parse(row.panes_json);
                }
                catch {
                    list = null;
                }
            inventories.set(key, Array.isArray(list) ? list : null);
        }
        return inventories.get(key)!;
    };
    const live = (list: unknown[], session: string, harness: string | null) => list.some(p => {
        const q = p as {
            dead?: unknown;
            session_uuid?: unknown;
            harness?: unknown;
        } | null;
        return !!q && typeof q === "object" && q.dead !== true && same(q.session_uuid, session) && (!q.harness || !harness || q.harness === harness);
    });
    const retired = tableExists(db, "fleet_checkin_retirements")
        ? db.prepare("SELECT 1 FROM fleet_checkin_retirements WHERE lower(session_uuid)=lower(?) AND state='retired' LIMIT 1") : null;
    const lastActivity = db.prepare(`SELECT MAX(s.last_at) last_at FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=lower(?)`);
    const current = db.prepare("SELECT machine,harness,session_uuid FROM ledger_agents WHERE handle=? AND external=0");
    return (machine, session, asker) => {
        const a = asker ? current.get(asker) as {
            machine: string | null;
            harness: string | null;
            session_uuid: string | null;
        } | undefined : undefined;
        const owner = a?.session_uuid && a.machine ? { machine: a.machine, session: a.session_uuid, harness: a.harness } :
            session && machine && !a ? { machine, session, harness: null } : null;
        if (!owner)
            return null;
        const ownerPanes = panes(owner.machine);
        if (!ownerPanes || live(ownerPanes, owner.session, owner.harness))
            return null;
        if (session && machine && !same(session, owner.session)) {
            const asking = panes(machine);
            if (!asking || live(asking, session, null))
                return null;
        }
        if (retired?.get(owner.session))
            return "retired";
        const last = (lastActivity.get(owner.machine, owner.session) as {
            last_at: string | null;
        } | undefined)?.last_at;
        const lastMs = last ? Date.parse(last) : NaN;
        if (!Number.isFinite(lastMs) || now - lastMs < GONE_QUIET_MS)
            return null;
        return "no_pane";
    };
}
export function goneAnsweredCards(db: DB, options: {
    now: number;
    asker?: string;
}): GoneCard[] {
    if (!tableExists(db, "for_you_questions"))
        return [];
    const judge = askerLiveness(db, options.now);
    const rows = db.prepare(`SELECT id,asker,machine,session_uuid,reason,answered_at FROM for_you_questions WHERE state='answered'${options.asker ? " AND asker=?" : ""} ORDER BY id`)
        .all(...(options.asker ? [options.asker] : [])) as Array<Omit<GoneCard, "gone" | "session_uuid"> & {
        session_uuid: string | null;
    }>;
    const out: GoneCard[] = [];
    for (const r of rows) {
        const gone = judge(r.machine, r.session_uuid, r.asker);
        if (gone)
            out.push({ ...r, session_uuid: (r.session_uuid ?? "").toLowerCase(), gone });
    }
    return out;
}
export function recordGoneAskerFlags(db: DB, options: {
    now: number;
    resident?: string | null;
}): number[] {
    ensureGoneSchema(db);
    const insert = db.prepare("INSERT OR IGNORE INTO for_you_gone_flags(question_id,session_uuid,asker,gone,flagged_at) VALUES(?,?,?,?,?)");
    const added: number[] = [];
    for (const c of goneAnsweredCards(db, { now: options.now })) {
        if (options.resident && c.asker === options.resident)
            continue;
        if (insert.run(c.id, c.session_uuid, c.asker, c.gone, options.now).changes)
            added.push(c.id);
    }
    return added;
}
export function pendingGoneAskerFlags(db: DB, now: number): {
    keys: Array<[
        number,
        string
    ]>;
    line: string | null;
} {
    if (!tableExists(db, "for_you_gone_flags"))
        return { keys: [], line: null };
    const rows = db.prepare(`SELECT g.question_id id,g.session_uuid,g.asker,g.gone,q.reason,q.answered_at FROM for_you_gone_flags g
    JOIN for_you_questions q ON q.id=g.question_id WHERE g.message_id IS NULL AND q.state='answered' ORDER BY g.question_id LIMIT ?`).all(FLAG_LIMIT) as Array<{
        id: number;
        session_uuid: string;
        asker: string;
        gone: string;
        reason: string;
        answered_at: number | null;
    }>;
    if (!rows.length)
        return { keys: [], line: null };
    const age = (at: number | null) => at === null ? "" : `, ${Math.max(0, Math.floor((now - at) / 3600000))} h`;
    const items = rows.map(r => `#${r.id} (@${r.asker}, ${r.reason}${age(r.answered_at)}, ${r.gone === "retired" ? "retired" : "no live session"})`);
    return { keys: rows.map(r => [r.id, r.session_uuid]),
        line: `Answered For you ${rows.length === 1 ? "card whose asker is" : "cards whose askers are"} gone: ${items.join(", ")}. ` +
            "Nobody will apply them now. Apply or resolve each yourself with a note, or hand it on." };
}
export function markGoneAskerFlagsSent(db: DB, keys: Array<[
    number,
    string
]>, messageId: number): void {
    if (!keys.length)
        return;
    const mark = db.prepare("UPDATE for_you_gone_flags SET message_id=? WHERE question_id=? AND session_uuid=? AND message_id IS NULL");
    for (const [id, session] of keys)
        mark.run(messageId, id, session);
}
