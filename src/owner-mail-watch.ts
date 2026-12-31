import { ownerRunMark } from "./owner-runs.js";
import type { DB } from "./db.js";
import { ensureOwnerInputSchema } from "./owner-input.js";
import { recordMessage } from "./team-space.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
import { queuePlatformWake, wakeLabel } from "./wake-requests.js";
export const OWNER_MAIL_FIRST_MS = 10 * 60000;
export const OWNER_MAIL_RENOTICE_MS = 60 * 60000;
export const OWNER_MAIL_WINDOW_MS = 24 * 3600000;
export const OWNER_MAIL_NOTICES_PER_PASS = 10;
export const OWNER_MAIL_ACTIVE_MS = 5 * 60000;
export const OWNER_MAIL_ACTIVE_CAP_MS = 45 * 60000;
const SYSTEM_HANDLES = new Set(["human", "earmark", "all"]);
type Row = Record<string, any>;
export type OwnerMailDecision = {
    message_id: number;
    handle: string;
    decision: "noticed" | "re-noticed" | "woken" | "not-woken" | "answered" | "skipped" | "expired" | "deferred";
    detail: string;
};
const has = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function ensureOwnerMailWatchSchema(db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS owner_mail_watch (
    message_id INTEGER PRIMARY KEY,
    handle TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','answered','skipped','expired')),
    reason TEXT,
    notices INTEGER NOT NULL DEFAULT 0,
    last_notice_ms INTEGER,
    last_notice_id INTEGER,
    wake_done INTEGER NOT NULL DEFAULT 0,
    wake_request_id INTEGER,
    wake_outcome TEXT,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  )`);
}
const minutes = (ms: number) => {
    const m = Math.max(0, Math.floor(ms / 60000));
    return m >= 120 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};
const ACK_WORDS = new Set(["good", "great", "nice", "job", "work", "cool", "ok", "okay", "thanks", "thank", "you", "thx", "ty",
    "perfect", "awesome", "excellent", "brilliant", "lovely", "sweet", "noted", "well", "bravo", "wow", "amazing"]);
export function acknowledgementOnly(body: unknown, names: string[] = []): boolean {
    const text = String(body ?? "").trim();
    if (!text || text.length > 40 || text.includes("?"))
        return false;
    const words = text.toLowerCase().replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, " ").replace(/[!.,;:~\-]/g, " ").split(/\s+/).filter(Boolean);
    if (!words.length)
        return /\p{Extended_Pictographic}/u.test(text);
    const own = new Set(names.filter(Boolean).flatMap(n => n.toLowerCase().replace(/^@/, "").split(/[\s-]+/)));
    return words.every(w => ACK_WORDS.has(w) || own.has(w)) && words.some(w => ACK_WORDS.has(w));
}
function skipReason(db: DB, agent: Row | undefined, residentHandle: string | null): string | null {
    if (!agent)
        return "not a registered agent";
    if (SYSTEM_HANDLES.has(agent.handle) || agent.handle === residentHandle)
        return agent.handle === residentHandle ? "Resident reads its own inbox" : "system handle";
    if (agent.external)
        return "guest";
    if (privateAgent(db, agent.handle))
        return "incognito chat";
    if (agent.machine && agent.session_uuid && ignoredSession(db, agent.machine, agent.session_uuid))
        return "excluded session";
    if (agent.session_uuid && has(db, "fleet_checkin_retirements") && db.prepare(`SELECT 1 FROM fleet_checkin_retirements
      WHERE handle=? AND session_uuid=? COLLATE NOCASE AND state='retired' LIMIT 1`).get(agent.handle, agent.session_uuid))
        return "retired by the fleet check-in";
    if (agent.machine && agent.session_uuid && db.prepare(`SELECT 1 FROM kills k WHERE k.machine=? AND k.session_uuid=? COLLATE NOCASE AND k.status='done'
      AND k.done_at >= COALESCE((SELECT MAX(s.last_at) FROM sessions s JOIN machines mc ON mc.id=s.machine_id
        WHERE mc.name=k.machine AND s.session_uuid=k.session_uuid),'') LIMIT 1`).get(agent.machine, agent.session_uuid))
        return "stopped";
    return null;
}
function answer(db: DB, message: Row, handle: string): Row | undefined {
    return db.prepare(`SELECT id FROM ledger_messages WHERE from_handle=? AND id>? AND topic!='status'
    AND (reply_to=? OR root_id=? OR to_addr='human') ORDER BY id LIMIT 1`)
        .get(handle, message.id, message.id, message.root_id ?? message.id) as Row | undefined;
}
function wasRead(db: DB, message: Row, agent: Row): boolean {
    const consumers = [`handle:${agent.handle}`, ...(agent.session_uuid ? [`session:${agent.session_uuid}`] : [])];
    return !!db.prepare(`SELECT 1 FROM ledger_deliveries WHERE message_id=? AND consumer IN (${consumers.map(() => "?").join(",")}) LIMIT 1`)
        .get(message.id, ...consumers);
}
function paneOf(db: DB, agent: Row): string | null {
    if (!agent.machine || !agent.session_uuid)
        return null;
    const runtime = db.prepare("SELECT tmux_target FROM session_runtime WHERE machine=? AND session_uuid=? COLLATE NOCASE ORDER BY updated_at DESC LIMIT 1")
        .get(agent.machine, agent.session_uuid) as Row | undefined;
    if (runtime?.tmux_target)
        return String(runtime.tmux_target);
    const saved = db.prepare(`SELECT s.tmux_target FROM sessions s JOIN machines mc ON mc.id=s.machine_id
    WHERE mc.name=? AND s.session_uuid=? AND s.tmux_target IS NOT NULL ORDER BY s.last_at DESC LIMIT 1`).get(agent.machine, agent.session_uuid) as Row | undefined;
    return saved?.tmux_target ? String(saved.tmux_target) : null;
}
function lastActivity(db: DB, agent: Row): number | null {
    if (!agent.machine || !agent.session_uuid)
        return null;
    const row = db.prepare(`SELECT MAX(s.last_at) AS at FROM sessions s JOIN machines mc ON mc.id=s.machine_id
    WHERE mc.name=? AND lower(s.session_uuid)=lower(?)`).get(agent.machine, agent.session_uuid) as Row | undefined;
    const at = Date.parse(row?.at ?? "");
    return Number.isFinite(at) ? at : null;
}
const deferredLogs = new WeakMap<DB, Set<number>>();
function wakeFor(db: DB, message: Row, agent: Row): {
    id: number | null;
    waiting: boolean;
    outcome: string;
} {
    const existing = agent.machine && agent.session_uuid ? db.prepare(`SELECT id,status,reason,kind FROM wake_requests WHERE message_id=? AND machine=? AND harness=?
    AND session_uuid=? COLLATE NOCASE ORDER BY id LIMIT 1`).get(message.id, agent.machine, agent.harness ?? "", agent.session_uuid) as Row | undefined : undefined;
    if (existing)
        return ["pending", "attempting"].includes(existing.status)
            ? { id: existing.id, waiting: true, outcome: `wake request ${wakeLabel(existing as {
                    id: number;
                    status: string;
                    reason: string;
                    kind: string | null;
                })} is already waiting; reused it, none added` }
            : { id: existing.id, waiting: false, outcome: `the wake for it (request #${existing.id}) already ended ${existing.status}; no second wake queued` };
    const queued = queuePlatformWake(db, message.id, agent.handle);
    return queued ? { id: queued.id, waiting: true, outcome: `queued one ordinary addressed wake (request #${queued.id}) under the usual device guards` }
        : { id: null, waiting: false, outcome: "no wake: this agent has no session the device may wake" };
}
export function runOwnerMailWatchPass(db: DB, options: {
    now?: number;
    log?: (line: string) => void;
} = {}): OwnerMailDecision[] {
    const now = options.now ?? Date.now(), log = options.log ?? ((line: string) => console.log(line));
    ensureOwnerInputSchema(db);
    ensureOwnerMailWatchSchema(db);
    db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES ('owner_mail_watch:since',?)").run(new Date(now).toISOString());
    const since = (db.prepare("SELECT v FROM meta WHERE k='owner_mail_watch:since'").get() as {
        v: string;
    }).v;
    const resident = has(db, "resident_profile") ? db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as Row | undefined : undefined;
    const assistant: string | null = resident?.handle ?? null;
    const decisions: OwnerMailDecision[] = [];
    const deferredLogged = deferredLogs.get(db) ?? new Set<number>();
    deferredLogs.set(db, deferredLogged);
    const decide = (d: OwnerMailDecision) => { decisions.push(d); log(`earmark owner-mail-watch: ${d.decision} ledger ${d.message_id} to @${d.handle}: ${d.detail}`); };
    const close = db.prepare("UPDATE owner_mail_watch SET state=?,reason=?,updated_ms=? WHERE message_id=?");
    const insertClosed = db.prepare(`INSERT INTO owner_mail_watch(message_id,handle,state,reason,created_ms,updated_ms) VALUES (?,?,?,?,?,?)
    ON CONFLICT(message_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,updated_ms=excluded.updated_ms`);
    const windowStart = new Date(Math.max(Date.parse(since) || 0, now - OWNER_MAIL_WINDOW_MS)).toISOString();
    const removing = new Set<string>(has(db, 'agent_removal_jobs') ? (db.prepare("SELECT json_extract(target_json,'$.handle') handle FROM agent_removal_jobs WHERE state IN ('preparing','verifying','removing')").all() as Row[]).map(r => r.handle) : []);
    const excluded = (handle: string) => {
        if (removing.has(handle))
            return true;
        const agent = db.prepare('SELECT machine,session_uuid FROM ledger_agents WHERE handle=?').get(handle) as Row | undefined;
        return !!(agent?.machine && agent.session_uuid && ignoredSession(db, agent.machine, agent.session_uuid));
    };
    for (const row of db.prepare(`SELECT w.message_id,w.handle FROM owner_mail_watch w JOIN ledger_messages m ON m.id=w.message_id
      WHERE w.state='open' AND m.ts < ?`).all(new Date(now - OWNER_MAIL_WINDOW_MS).toISOString()) as Row[]) {
        if (excluded(row.handle))
            continue;
        close.run("expired", "older than 24 h", now, row.message_id);
        decide({ message_id: row.message_id, handle: row.handle, decision: "expired", detail: "stopped watching after 24 h, still open" });
    }
    const candidates = db.prepare(`SELECT m.id,m.to_addr,m.ts,m.root_id,m.reply_to,m.body,p.reasons_json FROM ledger_messages m
      JOIN owner_input_provenance p ON p.message_id=m.id AND p.kind='ledger' AND COALESCE(p.ref,'')!='nudge'
      WHERE m.from_handle='human' AND m.topic!='status' AND m.ts >= ? AND m.ts <= ?
        AND instr(m.to_addr,':')=0 AND m.to_addr NOT IN ('all','human','earmark')
        AND NOT EXISTS (SELECT 1 FROM owner_mail_watch w WHERE w.message_id=m.id AND w.state!='open')
      ORDER BY m.id`).all(windowStart, new Date(now - OWNER_MAIL_FIRST_MS).toISOString()) as Row[];
    type Due = {
        m: Row;
        agent: Row;
        state: Row | undefined;
        read: boolean;
        age: number;
    };
    const due = new Map<string, Due[]>();
    for (const m of candidates) {
        const handle = String(m.to_addr);
        if (excluded(handle))
            continue;
        const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined;
        const skip = skipReason(db, agent, assistant);
        const state = db.prepare("SELECT * FROM owner_mail_watch WHERE message_id=?").get(m.id) as Row | undefined;
        if (skip) {
            insertClosed.run(m.id, handle, "skipped", skip, now, now);
            decide({ message_id: m.id, handle, decision: "skipped", detail: skip });
            continue;
        }
        const replied = answer(db, m, handle);
        if (replied) {
            insertClosed.run(m.id, handle, "answered", `ledger ${replied.id}`, now, now);
            deferredLogged.delete(m.id);
            decide({ message_id: m.id, handle, decision: "answered", detail: `by ledger ${replied.id}${state?.notices ? ` after ${state.notices} notice(s)` : ""}` });
            continue;
        }
        if (ownerRunMark(db, handle, now)) {
            if (!wasRead(db, m, agent!) && !state?.wake_done)
                db.transaction(() => {
                    const wake = wakeFor(db, m, agent!);
                    db.prepare(`INSERT INTO owner_mail_watch(message_id,handle,state,wake_done,wake_request_id,wake_outcome,created_ms,updated_ms)
          VALUES (?,?,'open',1,?,?,?,?) ON CONFLICT(message_id) DO UPDATE SET wake_done=1,
            wake_request_id=COALESCE(excluded.wake_request_id,wake_request_id),wake_outcome=excluded.wake_outcome,updated_ms=excluded.updated_ms`)
                        .run(m.id, handle, wake.id, wake.outcome, now, now);
                    decide({ message_id: m.id, handle, decision: wake.waiting ? "woken" : "not-woken", detail: wake.outcome });
                })();
            continue;
        }
        if (state && state.last_notice_ms != null && now - state.last_notice_ms < OWNER_MAIL_RENOTICE_MS)
            continue;
        if (!assistant)
            continue;
        const read = wasRead(db, m, agent!);
        if (read && acknowledgementOnly(m.body, [handle, String(agent!.display_name ?? "")])) {
            insertClosed.run(m.id, handle, "skipped", "acknowledgement only, read, no reply expected", now, now);
            deferredLogged.delete(m.id);
            decide({ message_id: m.id, handle, decision: "skipped", detail: "acknowledgement only, read, no reply expected" });
            continue;
        }
        const age = now - Date.parse(m.ts);
        const active = read && !state?.notices ? lastActivity(db, agent!) : null;
        if (read && !state?.notices && active !== null && now - active < OWNER_MAIL_ACTIVE_MS && age < OWNER_MAIL_ACTIVE_CAP_MS) {
            if (!deferredLogged.has(m.id)) {
                deferredLogged.add(m.id);
                decide({ message_id: m.id, handle, decision: "deferred", detail: `read; its session wrote ${minutes(now - active)} ago, so the notice waits while it works (at most until ${minutes(OWNER_MAIL_ACTIVE_CAP_MS)} old)` });
            }
            continue;
        }
        if (!due.has(handle))
            due.set(handle, []);
        due.get(handle)!.push({ m, agent: agent!, state, read, age });
    }
    let notices = 0;
    for (const [handle, items] of due) {
        if (notices >= OWNER_MAIL_NOTICES_PER_PASS)
            break;
        const agent = items[0].agent;
        db.transaction(() => {
            const pane = paneOf(db, agent);
            const name = agent.display_name && agent.display_name !== handle ? `${agent.display_name} (@${handle})` : `@${handle}`;
            const where = [agent.machine ? `on ${agent.machine}` : "on an unknown device", pane ? `pane ${pane}` : null,
                agent.session_uuid ? `session ${agent.session_uuid}` : null].filter(Boolean).join(", ");
            const parts = items.map(({ m, state, read, age }) => {
                let wake: ReturnType<typeof wakeFor> | null = null;
                if (!read && !state?.wake_done)
                    wake = wakeFor(db, m, agent);
                let reasons: string[] = [];
                try {
                    const parsed = JSON.parse(m.reasons_json ?? "[]");
                    if (Array.isArray(parsed))
                        reasons = parsed.filter((r): r is string => typeof r === "string");
                }
                catch { }
                const status = read ? `was read but has no reply after ${minutes(age)}` : `is still unread after ${minutes(age)}`;
                const wakeLine = read ? "No wake: it was read, and this watch never types for mail already read."
                    : wake ? `Wake: ${wake.outcome}.`
                        : `Wake: ${state?.wake_outcome ?? "already handled"} (one per message).`;
                return { m, state, read, age, wake, reasons, status, wakeLine };
            });
            const tail = ` I will tell you again every ${OWNER_MAIL_RENOTICE_MS / 60000} min until @${handle} replies (in that thread or any message to Owner), for up to 24 h.` +
                ` This notice reads ledger state only and sends no pane input itself.`;
            const marked = (p: typeof parts[number]) => p.reasons.length ? ` Marked possibly automated (${p.reasons.join(", ")}).` : "";
            const body = parts.length === 1
                ? `Owner's message to ${name} ${parts[0].status}: ledger ${parts[0].m.id} (${where}).${marked(parts[0])} ${parts[0].wakeLine}${tail}`
                : `Owner's ${parts.length} messages to ${name} are waiting (${where}):\n` +
                    parts.map(p => `- ledger ${p.m.id} ${p.status}.${marked(p)} ${p.wakeLine}`).join("\n") + `\n${tail.trim()}`;
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES ('earmark',?,'note','message',?,'normal')")
                .run(assistant, body).lastInsertRowid);
            recordMessage(db, id, []);
            for (const p of parts) {
                db.prepare(`INSERT INTO owner_mail_watch(message_id,handle,state,notices,last_notice_ms,last_notice_id,wake_done,wake_request_id,wake_outcome,created_ms,updated_ms)
          VALUES (?,?,'open',1,?,?,?,?,?,?,?) ON CONFLICT(message_id) DO UPDATE SET notices=notices+1,last_notice_ms=excluded.last_notice_ms,
            last_notice_id=excluded.last_notice_id,wake_done=MAX(wake_done,excluded.wake_done),
            wake_request_id=COALESCE(excluded.wake_request_id,wake_request_id),wake_outcome=COALESCE(excluded.wake_outcome,wake_outcome),updated_ms=excluded.updated_ms`)
                    .run(p.m.id, handle, now, id, p.wake ? 1 : 0, p.wake?.id ?? null, p.wake?.outcome ?? null, now, now);
                decide({ message_id: p.m.id, handle, decision: p.state?.notices ? "re-noticed" : "noticed", detail: `${p.read ? "read, unanswered" : "unread"}, ${minutes(p.age)} old; notice ledger ${id} to @${assistant}` });
                if (p.wake)
                    decide({ message_id: p.m.id, handle, decision: p.wake.waiting ? "woken" : "not-woken", detail: p.wake.outcome });
            }
        })();
        notices++;
    }
    return decisions;
}
