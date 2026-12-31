import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { canForceReviveSql, canReviveSql } from "./revival.js";
import { currentParentFilter } from "./launch-parents.js";
import { finishedRunText, freshJobRunOf, holdForNextRun } from "./job-run-mail.js";
import { reviveForOwner } from "./owner-dm-revive.js";
export type NoSessionOptions = {
    ownDevices?: () => readonly string[];
};
export function ensureNoSessionSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS wake_no_session_notices (
    to_handle TEXT NOT NULL, message_id INTEGER NOT NULL, notified_to TEXT, notice_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY(to_handle, message_id))`);
    db.exec("CREATE INDEX IF NOT EXISTS wake_no_session_notices_window ON wake_no_session_notices(to_handle, notified_to, created_at)");
    if (!(db.prepare("PRAGMA table_info(wake_no_session_notices)").all() as {
        name: string;
    }[]).some(c => c.name === "ended_session"))
        db.exec("ALTER TABLE wake_no_session_notices ADD COLUMN ended_session TEXT");
    db.exec(`CREATE TABLE IF NOT EXISTS session_normal_endings (
    machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
    PRIMARY KEY(machine,harness,session_uuid))`);
    db.exec(`CREATE TABLE IF NOT EXISTS codex_subagents (
    machine_id INTEGER NOT NULL, subagent_uuid TEXT NOT NULL, parent_session_id TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), PRIMARY KEY(machine_id, subagent_uuid))`);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function recordCodexSubagent(db: DB, machineId: number, subagentUuid: unknown, parentSessionId: string, parentUuid: string): void {
    if (typeof subagentUuid !== "string" || !UUID.test(subagentUuid) || subagentUuid.toLowerCase() === parentUuid.toLowerCase())
        return;
    ensureNoSessionSchema(db);
    db.prepare(`INSERT INTO codex_subagents(machine_id,subagent_uuid,parent_session_id) VALUES (?,?,?)
    ON CONFLICT(machine_id,subagent_uuid) DO UPDATE SET parent_session_id=excluded.parent_session_id,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(machineId, subagentUuid.toLowerCase(), parentSessionId);
}
export interface SubagentParent {
    parent_session_id: string;
    parent_handle: string | null;
}
export function codexSubagentParent(db: DB, machine: string, uuid: string): SubagentParent | null {
    ensureNoSessionSchema(db);
    return (db.prepare(`SELECT c.parent_session_id, (SELECT a.handle FROM ledger_agents a WHERE a.session_uuid=s.session_uuid
      AND a.machine=m.name AND a.harness='codex' AND a.external=0 ORDER BY a.last_seen DESC LIMIT 1) parent_handle
    FROM codex_subagents c JOIN machines m ON m.id=c.machine_id LEFT JOIN sessions s ON s.id=c.parent_session_id
    WHERE lower(m.name)=lower(?) AND c.subagent_uuid=lower(?)`).get(machine, uuid) as SubagentParent | undefined) ?? null;
}
export function subagentFromSessionId(db: DB, sessionId: string): SubagentParent | null {
    const match = /^(\d+):codex:([0-9a-f-]{36})$/i.exec(sessionId);
    if (!match)
        return null;
    const machine = db.prepare("SELECT name FROM machines WHERE id=?").get(Number(match[1])) as {
        name: string;
    } | undefined;
    return machine ? codexSubagentParent(db, machine.name, match[2]) : null;
}
export function recordSessionEndings(db: DB, machine: string, panes: {
    harness: string;
    session_uuid: string;
    dead: boolean;
    exit_status?: number | null;
}[]): void {
    ensureNoSessionSchema(db);
    const groups = new Map<string, typeof panes>();
    for (const p of panes) {
        if (!p.session_uuid || !p.harness)
            continue;
        const key = `${p.harness}:${p.session_uuid}`;
        groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    for (const group of groups.values()) {
        const p = group[0];
        db.prepare("DELETE FROM session_normal_endings WHERE machine=? AND harness=? AND session_uuid=?").run(machine, p.harness, p.session_uuid);
        if (group.every(pane => pane.dead && pane.exit_status === 0))
            db.prepare("INSERT OR IGNORE INTO session_normal_endings(machine,harness,session_uuid) VALUES (?,?,?)").run(machine, p.harness, p.session_uuid);
    }
}
export function finishedRecipient(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): {
    reason: string;
    contact: string | null;
} | null {
    const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const kind = has("fleet_checkin_retirements") && (db.prepare("PRAGMA table_info(fleet_checkin_retirements)").all() as {
        name: string;
    }[]).some(c => c.name === "kind") ? "r.kind" : "'finished'";
    const retired = has("fleet_checkin_retirements") ? db.prepare(`SELECT r.parent_handle, ${kind} kind FROM fleet_checkin_retirements r
    WHERE r.machine=? COLLATE NOCASE AND r.harness=? AND r.session_uuid=? AND r.state='retired'
      AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine=r.machine COLLATE NOCASE AND l.harness=r.harness
        AND l.resume_uuid=r.session_uuid AND l.status='launched' AND julianday(l.created_at)>julianday(r.updated_at/1000.0,'unixepoch'))
    ORDER BY r.updated_at DESC LIMIT 1`).get(target.machine, target.harness, target.session_uuid) as {
        parent_handle: string | null;
        kind: string;
    } | undefined : undefined;
    const stopped = db.prepare(`SELECT 1 FROM kills k WHERE k.machine=? COLLATE NOCASE AND k.harness=? AND k.session_uuid=? AND k.status='done'
    AND k.done_at>=COALESCE((SELECT MAX(s.last_at) FROM sessions s JOIN machines m ON m.id=s.machine_id
      WHERE m.name=k.machine COLLATE NOCASE AND s.harness=k.harness AND s.session_uuid=k.session_uuid),'')
    AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.machine=k.machine COLLATE NOCASE AND l.harness=k.harness
      AND l.resume_uuid=k.session_uuid AND l.status='launched' AND l.created_at>k.done_at) LIMIT 1`)
        .get(target.machine, target.harness, target.session_uuid);
    const normal = has("session_normal_endings") && db.prepare("SELECT 1 FROM session_normal_endings WHERE machine=? AND harness=? AND session_uuid=?")
        .get(target.machine, target.harness, target.session_uuid);
    if (!retired && !normal && !stopped)
        return null;
    const parent = retired?.parent_handle ?? (has("launch_parents") ? (db.prepare(`SELECT p.handle FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND l.machine=? COLLATE NOCASE AND l.harness=? AND p.kind='agent'${currentParentFilter(db)} ORDER BY p.launch_id DESC LIMIT 1`)
        .get(target.session_uuid, target.machine, target.harness) as {
        handle: string | null;
    } | undefined)?.handle : null);
    const lead = !parent && has("workstreams") ? (db.prepare(`SELECT DISTINCT w.lead FROM sessions s
    JOIN machines m ON m.id=s.machine_id JOIN assignments a ON a.session_id=s.id
    JOIN workstreams w ON EXISTS (SELECT 1 FROM json_each(w.addresses_json) address WHERE address.value='project:'||a.project_id)
    WHERE s.session_uuid=? AND s.harness=? AND m.name=? COLLATE NOCASE AND w.archived=0 AND w.lead IS NOT NULL
    ORDER BY w.lead LIMIT 2`).all(target.session_uuid, target.harness, target.machine) as {
        lead: string;
    }[]) : [];
    return { reason: retired ? (retired.kind === "idle" ? "stopped after a week with no work of its own" : "retired after finishing its work") : stopped ? "its session was deliberately stopped" : "its session ended normally", contact: parent ?? (lead.length === 1 ? lead[0].lead : null) };
}
export function noSessionAction(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): string {
    const parent = target.harness === "codex" ? codexSubagentParent(db, target.machine, target.session_uuid) : null;
    if (parent)
        return `It is a Codex subagent inside ${parent.parent_handle ? `@${parent.parent_handle}'s` : "another"} session ${parent.parent_session_id} ` +
            `and has no terminal of its own, so it cannot be revived by itself. Ask ${parent.parent_handle ? `@${parent.parent_handle}` : "that session"} instead, ` +
            `or have Resident revive ${parent.parent_session_id} if it has stopped.`;
    const recorded = db.prepare(`SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE s.session_uuid=? AND lower(m.name)=lower(?) AND s.harness=? ORDER BY s.last_at DESC LIMIT 1`)
        .get(target.session_uuid, target.machine, target.harness) as {
        id: string;
    } | undefined;
    if (recorded)
        return `Revive it: ask Resident to revive session ${recorded.id} (POST /api/v1/ledger/revive {"session_id":"${recorded.id}"}).`;
    return "There is no recorded session to revive: ask Resident to launch a replacement.";
}
export function hubSeesActive(db: DB, target: {
    machine: string;
    harness: string;
    session_uuid: string;
}): boolean {
    if (db.prepare(`SELECT 1 FROM tmux_inventory t, json_each(t.panes_json) p
      WHERE lower(t.machine)=lower(?) AND t.updated_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')
        AND json_extract(p.value,'$.session_uuid')=? AND json_extract(p.value,'$.harness')=? AND json_extract(p.value,'$.dead')=0`)
        .get(target.machine, target.session_uuid, target.harness))
        return true;
    const recorded = db.prepare(`SELECT ${canForceReviveSql()} resumable, ${canReviveSql()} revivable
      FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE s.session_uuid=? AND lower(m.name)=lower(?) AND s.harness=? ORDER BY s.last_at DESC LIMIT 1`)
        .get(target.session_uuid, target.machine, target.harness) as {
        resumable: number;
        revivable: number;
    } | undefined;
    return !!recorded && recorded.resumable === 1 && recorded.revivable === 0;
}
type WakeRow = {
    id: number;
    from_handle: string;
    to_handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
    message_id: number;
};
export const NOTICE_WINDOW_MS = 6 * 3600000;
export function noteNoSession(db: DB, row: WakeRow, now = Date.now(), options: NoSessionOptions = {}): number | null {
    ensureNoSessionSchema(db);
    if (db.prepare("SELECT 1 FROM wake_no_session_notices WHERE to_handle=? AND message_id=?").get(row.to_handle, row.message_id)) {
        if (!hubSeesActive(db, row)) {
            const run = freshJobRunOf(db, row, now);
            if (run)
                holdForNextRun(db, run, row);
        }
        return null;
    }
    return db.transaction(() => sendNoSessionNote(db, row, now, options))();
}
const residentOf = (db: DB): string | null => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
    ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle?: string;
    } | undefined)?.handle ?? null : null;
function sendNoSessionNote(db: DB, row: WakeRow, now: number, options: NoSessionOptions): number | null {
    if (db.prepare("SELECT 1 FROM ledger_deliveries WHERE consumer=? AND message_id=?").get(`session:${row.session_uuid}`, row.message_id))
        return null;
    const resident = residentOf(db);
    const sender = row.from_handle === "human" ? resident
        : db.prepare(`SELECT 1 FROM ledger_agents WHERE handle=? AND external=0 AND handle NOT IN ('earmark','human','all')
        AND (session_uuid IS NOT NULL OR harness IS NOT NULL)`).get(row.from_handle) ? row.from_handle : null;
    if (sender && sender === row.to_handle)
        return null;
    if (hubSeesActive(db, row))
        return null;
    const receipt = db.prepare("INSERT OR IGNORE INTO wake_no_session_notices(to_handle,message_id,notified_to,notice_id,ended_session) VALUES (?,?,?,?,?)");
    const run = freshJobRunOf(db, row, now);
    if (run)
        holdForNextRun(db, run, row);
    const revive = !run ? reviveForOwner(db, row, { ownDevices: options.ownDevices?.() ?? [], resident }) : null;
    if (revive && "wait" in revive)
        return null;
    if (revive && "revived" in revive && revive.revived) {
        receipt.run(row.to_handle, row.message_id, revive.parent, revive.note_id ?? (revive.parent ? (db.prepare(`SELECT note_id FROM owner_dm_revives
      WHERE launch_id=? AND note_id IS NOT NULL LIMIT 1`).get(revive.launch_id) as {
            note_id: number;
        } | undefined)?.note_id ?? null : null), row.session_uuid);
        return revive.note_id;
    }
    if (!sender) {
        if (run)
            receipt.run(row.to_handle, row.message_id, null, null, row.session_uuid);
        return null;
    }
    const agent = db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(row.to_handle) as {
        display_name?: string;
    } | undefined;
    const who = `@${row.to_handle}${agent?.display_name ? ` (${agent.display_name})` : ""} on ${row.machine}`;
    const post = (body: string): number => {
        const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
      VALUES('earmark',?,'note','message',?,'normal')`).run(sender, body).lastInsertRowid);
        recordMessage(db, id, []);
        queuePlatformWake(db, id, sender);
        return id;
    };
    const whose = row.from_handle === "human" ? "Owner's message" : "Your message";
    if (run) {
        const prior = db.prepare(`SELECT notice_id FROM wake_no_session_notices
      WHERE to_handle=? AND notified_to=? AND ended_session=? AND notice_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`)
            .get(row.to_handle, sender, row.session_uuid) as {
            notice_id: number;
        } | undefined;
        if (prior) {
            receipt.run(row.to_handle, row.message_id, sender, prior.notice_id, row.session_uuid);
            return null;
        }
        const id = post(`${whose} #${row.message_id} to ${who}: saved, not delivered: ${finishedRunText(run, resident)}`);
        receipt.run(row.to_handle, row.message_id, sender, id, row.session_uuid);
        return id;
    }
    const finished = finishedRecipient(db, row);
    if (finished) {
        const prior = db.prepare(`SELECT notice_id FROM wake_no_session_notices
      WHERE to_handle=? AND notified_to=? AND ended_session=? AND notice_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`)
            .get(row.to_handle, sender, row.session_uuid) as {
            notice_id: number;
        } | undefined;
        if (prior) {
            receipt.run(row.to_handle, row.message_id, sender, prior.notice_id, row.session_uuid);
            return null;
        }
        const id = post(`${whose} #${row.message_id} to ${who}: saved, not delivered: ${finished.reason}. ` +
            (revive && !revive.revived ? `Earmark did not revive it: ${revive.reason}. ` : "") + `Contact ${finished.contact ? `@${finished.contact}` : resident ? `@${resident}` : "the project lead"} for follow-up.`);
        receipt.run(row.to_handle, row.message_id, sender, id, row.session_uuid);
        return id;
    }
    const since = new Date(now - NOTICE_WINDOW_MS).toISOString();
    const prior = db.prepare(`SELECT notice_id, MIN(created_at) sent_at FROM wake_no_session_notices WHERE to_handle=? AND notified_to=?
    AND notice_id IS NOT NULL AND ended_session IS NULL GROUP BY notice_id HAVING sent_at>=? ORDER BY sent_at DESC LIMIT 1`)
        .get(row.to_handle, sender, since) as {
        notice_id: number;
    } | undefined;
    const current = (db.prepare("SELECT session_uuid FROM ledger_agents WHERE handle=?").get(row.to_handle) as {
        session_uuid: string | null;
    } | undefined)?.session_uuid;
    const consumers = [`session:${row.session_uuid}`, `handle:${row.to_handle}`, ...(current ? [`session:${current}`] : [])];
    const back = prior && db.prepare(`SELECT 1 FROM ledger_deliveries d WHERE d.consumer IN (${consumers.map(() => "?").join(",")})
    AND (d.message_id>? OR d.message_id IN (SELECT message_id FROM wake_no_session_notices WHERE to_handle=? AND notice_id=?)) LIMIT 1`)
        .get(...consumers, prior.notice_id, row.to_handle, prior.notice_id);
    if (prior && !back) {
        receipt.run(row.to_handle, row.message_id, sender, prior.notice_id, null);
        return null;
    }
    const from = sender === resident ? [resident, "human"] : [sender];
    const held = [...new Set([row.message_id, ...(db.prepare(`SELECT DISTINCT w.message_id FROM wake_requests w
      WHERE w.to_handle=? AND w.status='pending' AND w.reason='no_session' AND w.from_handle IN (${from.map(() => "?").join(",")})
        AND NOT EXISTS (SELECT 1 FROM wake_no_session_notices n WHERE n.to_handle=w.to_handle AND n.message_id=w.message_id)
        AND NOT EXISTS (SELECT 1 FROM ledger_deliveries d WHERE d.consumer=? AND d.message_id=w.message_id)
      ORDER BY w.message_id`).all(row.to_handle, ...from, `session:${row.session_uuid}`) as {
                message_id: number;
            }[]).map(r => r.message_id)])].sort((a, b) => a - b);
    const siteowner = row.from_handle === "human" && held.length === 1;
    const list = held.length === 1 ? `#${held[0]}` : `${held.slice(0, -1).map(id => `#${id}`).join(", ")} and #${held.at(-1)}`;
    const id = post(`${siteowner ? "Owner's message" : held.length === 1 ? "Your message" : "Messages"} ${list} to ${who}: ` +
        `saved, not delivered: no live session. ${revive && !revive.revived ? `Earmark did not revive it: ${revive.reason}. ` : ""}${noSessionAction(db, row)} Later messages to it wait in its inbox without another notice for ${NOTICE_WINDOW_MS / 3600000} h.`);
    for (const message of held)
        receipt.run(row.to_handle, message, sender, id, null);
    return id;
}
export function noSessionWaits(db: DB, now = Date.now(), minutes = 10): {
    name: string;
    machine: string;
    messages: number;
    minutes: number;
}[] {
    ensureNoSessionSchema(db);
    const rows = db.prepare(`SELECT w.to_handle handle, w.machine, w.harness, w.session_uuid, COALESCE(a.display_name, w.to_handle) name,
      COUNT(DISTINCT w.message_id) messages, MIN(COALESCE(w.no_session_at, w.updated_at)) oldest
    FROM wake_requests w LEFT JOIN ledger_agents a ON a.handle=w.to_handle
    WHERE w.status='pending' AND w.reason='no_session' AND COALESCE(w.no_session_at, w.updated_at)<=?
    GROUP BY w.to_handle, w.machine, w.harness, w.session_uuid ORDER BY oldest`).all(new Date(now - minutes * 60000).toISOString()) as {
        handle: string;
        machine: string;
        harness: string;
        session_uuid: string;
        name: string;
        messages: number;
        oldest: string;
    }[];
    const waits = new Map<string, {
        name: string;
        machine: string;
        messages: number;
        oldest: string;
    }>();
    for (const r of rows) {
        if (finishedRecipient(db, r))
            continue;
        const key = `${r.handle}\u0000${r.machine}`, prior = waits.get(key);
        if (prior) {
            prior.messages += r.messages;
            if (r.oldest < prior.oldest)
                prior.oldest = r.oldest;
        }
        else
            waits.set(key, { name: r.name, machine: r.machine, messages: r.messages, oldest: r.oldest });
    }
    return [...waits.values()].sort((a, b) => a.oldest.localeCompare(b.oldest))
        .map(r => ({ name: r.name, machine: r.machine, messages: r.messages, minutes: Math.floor((now - Date.parse(r.oldest)) / 60000) }));
}
