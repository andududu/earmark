import { postUpdate } from "./for-you-updates.js";
import { instantOf } from "./instants.js";
import { draftBlocks } from "./draft-blocks.js";
import { noSessionWaits } from "./no-session.js";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { antigravityPools, deviceStatuses, providerForHarness } from "./subscription-usage.js";
import { assessResidentLane } from "./subscription-watchdog.js";
import type { OwnerNotification } from "./autonomy-runtime-api.js";
import { FOR_YOU_APPLY_WITHIN_MS, FOR_YOU_SENSITIVE, forYouCitations, openForYouFor, unappliedForYou, urgentOpenForYou, type UnappliedForYou } from "./for-you.js";
import { lastRealWork } from "./real-work.js";
import { autoRetireConfig, clearStanding, idleRetireConfig, mountRetire, retiredForDigest, runIdleRetireStep, runRetireStep, setStanding, type AutoRetireConfig, type IdleRetireConfig, type RetiredLine, type RetireStepResult } from "./fleet-retire.js";
import { idleLeadConfig, markIdleFlagsSent, mountIdleLeads, pendingIdleFlags, type IdleLeadConfig } from "./idle-leads.js";
import { markGoneAskerFlagsSent, pendingGoneAskerFlags, recordGoneAskerFlags } from "./for-you-gone.js";
export type FleetCheckinConfig = {
    enabled: boolean;
    sender: string | null;
    everyMinutes: number;
    answerMinutes: number;
    activeHours: number;
    maxAgents: number;
    goals: boolean;
    autoRetire: AutoRetireConfig;
    idleRetire: IdleRetireConfig;
    idleAskHours: number;
    quietSkip: boolean;
    unchangedSkip: boolean;
    reconcileHours: number;
    refreshHours: number;
    digestUpdates: boolean;
    idleLeads: IdleLeadConfig;
};
export const FLEET_CHECKIN_DEFAULTS = { everyMinutes: 180, answerMinutes: 45, activeHours: 12, maxAgents: 40, refreshHours: 6, reconcileHours: 24, idleAskHours: 48 } as const;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function fleetCheckinConfig(raw: unknown): FleetCheckinConfig {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>, D = FLEET_CHECKIN_DEFAULTS;
    const num = (v: unknown, min: number, max: number, fallback: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
    const sender = typeof r.sender === "string" && HANDLE.test(r.sender) ? r.sender : null;
    return { enabled: r.enabled === true && sender !== null, sender, everyMinutes: num(r.everyMinutes, 30, 1440, D.everyMinutes),
        answerMinutes: num(r.answerMinutes, 10, 240, D.answerMinutes), activeHours: num(r.activeHours, 1, 72, D.activeHours),
        maxAgents: num(r.maxAgents, 1, 100, D.maxAgents), goals: r.goals === true, autoRetire: autoRetireConfig(r.autoRetire), idleRetire: idleRetireConfig(r.idleRetire), idleAskHours: num(r.idleAskHours, 12, 720, D.idleAskHours),
        unchangedSkip: r.unchangedSkip !== false, reconcileHours: num(r.reconcileHours, 1, 48, D.reconcileHours),
        quietSkip: r.quietSkip === true, refreshHours: num(r.refreshHours, 1, 48, D.refreshHours), digestUpdates: r.digestUpdates !== false,
        idleLeads: idleLeadConfig(r.idleLeads) };
}
export type CheckinStatus = "working" | "waiting" | "blocked" | "finished" | "standing" | "unclear";
export type CheckinAnswer = {
    status: CheckinStatus;
    done: string | null;
    next: string | null;
    blocked: string | null;
    kept: string | null;
    waitingOnOwner?: string;
    reason?: string | null;
};
function ensureSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS fleet_checkin_cycles (
      id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, closes_at INTEGER NOT NULL, closed_at INTEGER,
      asked INTEGER NOT NULL DEFAULT 0, answered INTEGER NOT NULL DEFAULT 0,
      digest_signature TEXT, digest_outcome TEXT, notice_id TEXT);
    CREATE TABLE IF NOT EXISTS fleet_checkin_asks (
      cycle_id INTEGER NOT NULL, handle TEXT NOT NULL, machine TEXT NOT NULL, harness TEXT NOT NULL, session_uuid TEXT NOT NULL,
      message_id INTEGER NOT NULL, wake_request_id INTEGER, asked_at INTEGER NOT NULL,
      reply_message_id INTEGER, replied_at INTEGER, status TEXT, done TEXT, next TEXT, blocked TEXT, quiet_since_last INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (cycle_id, handle));
    CREATE INDEX IF NOT EXISTS fleet_checkin_asks_message ON fleet_checkin_asks(message_id);`);
    const cycleColumns = (db.prepare("PRAGMA table_info(fleet_checkin_cycles)").all() as {
        name: string;
    }[]).map(c => c.name);
    if (!cycleColumns.includes("digest_body"))
        db.exec("ALTER TABLE fleet_checkin_cycles ADD COLUMN digest_body TEXT");
    for (const name of ["unchanged_standing", "unchanged_waiting"])
        if (!cycleColumns.includes(name))
            db.exec(`ALTER TABLE fleet_checkin_cycles ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    if (!cycleColumns.includes("skipped_json"))
        db.exec("ALTER TABLE fleet_checkin_cycles ADD COLUMN skipped_json TEXT");
    if (!cycleColumns.includes("assistant_signature"))
        db.exec("ALTER TABLE fleet_checkin_cycles ADD COLUMN assistant_signature TEXT");
    if (!cycleColumns.includes("assistant_message_id"))
        db.exec("ALTER TABLE fleet_checkin_cycles ADD COLUMN assistant_message_id INTEGER");
    const askColumns = (db.prepare("PRAGMA table_info(fleet_checkin_asks)").all() as {
        name: string;
    }[]).map(c => c.name);
    if (!askColumns.includes("kept"))
        db.exec("ALTER TABLE fleet_checkin_asks ADD COLUMN kept TEXT");
    if (!askColumns.includes("nudge"))
        db.exec("ALTER TABLE fleet_checkin_asks ADD COLUMN nudge TEXT");
    if (!askColumns.includes("waiting_on_siteowner"))
        db.exec("ALTER TABLE fleet_checkin_asks ADD COLUMN waiting_on_siteowner TEXT");
    if (!askColumns.includes("unchanged_facts"))
        db.exec("ALTER TABLE fleet_checkin_asks ADD COLUMN unchanged_facts TEXT");
    for (const [name, type] of [["kind", "TEXT"], ["claimed", "TEXT"], ["verdict", "TEXT"], ["evidence_json", "TEXT"],
        ["stall_count", "INTEGER NOT NULL DEFAULT 0"], ["was_next", "TEXT"]] as const)
        if (!askColumns.includes(name))
            db.exec(`ALTER TABLE fleet_checkin_asks ADD COLUMN ${name} ${type}`);
    ensureCheckinIndexes(db);
}
const CHECKIN_INDEXES: Array<[
    table: string,
    sql: string
]> = [
    ["fleet_checkin_asks", "CREATE INDEX IF NOT EXISTS fleet_checkin_asks_handle ON fleet_checkin_asks(handle, cycle_id)"],
    ["fleet_checkin_asks", "CREATE INDEX IF NOT EXISTS fleet_checkin_answered ON fleet_checkin_asks(handle,cycle_id) WHERE reply_message_id IS NOT NULL"],
    ["sessions", "CREATE INDEX IF NOT EXISTS idx_checkin_activity ON sessions(session_uuid,machine_id,last_at)"],
    ["kills", "CREATE INDEX IF NOT EXISTS idx_checkin_stops ON kills(lower(session_uuid),status)"],
    ["fleet_checkin_asks", "CREATE INDEX IF NOT EXISTS fleet_checkin_asks_session_lower ON fleet_checkin_asks(lower(session_uuid))"],
    ["sessions", "CREATE INDEX IF NOT EXISTS idx_sessions_uuid_lower ON sessions(lower(session_uuid))"],
    ["wake_requests", "CREATE INDEX IF NOT EXISTS idx_wake_requests_session_lower ON wake_requests(lower(session_uuid))"],
    ["runtime_wakes", "CREATE INDEX IF NOT EXISTS idx_runtime_wakes_uuid_lower ON runtime_wakes(lower(session_uuid))"],
    ["launches", "CREATE INDEX IF NOT EXISTS idx_launches_resume_lower ON launches(lower(resume_uuid))"],
    ["ledger_agents", "CREATE INDEX IF NOT EXISTS idx_ledger_agents_uuid_lower ON ledger_agents(lower(session_uuid))"],
    ["launch_parents", "CREATE INDEX IF NOT EXISTS idx_launch_parent_session_lower ON launch_parents(lower(session_uuid))"],
    ["launch_parents", "CREATE INDEX IF NOT EXISTS idx_launch_child_session_lower ON launch_parents(lower(child_session_uuid))"],
    ["ledger_messages", "CREATE INDEX IF NOT EXISTS idx_ledger_messages_to_lower ON ledger_messages(lower(to_addr), id)"],
];
export const CHECKIN_INDEX_NAMES = CHECKIN_INDEXES.map(([, sql]) => /EXISTS (\S+)/.exec(sql)![1]);
function ensureCheckinIndexes(db: DB): void {
    for (const [table, sql] of CHECKIN_INDEXES)
        if (tableExists(db, table))
            db.exec(sql);
}
export function plain(text: string | null, max = 160): string | null {
    if (!text)
        return null;
    const JARGON = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|\b[a-f0-9]{7,64}\b|(?:~|\$HOME)?\/(?:[\w.@-]+\/)+[\w.@-]*|#\d+/i;
    const cleaned = text
        .replace(/\s*\([^()]*\)/g, aside => JARGON.test(aside) ? "" : aside)
        .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, "")
        .replace(/\b[a-f0-9]{7,64}\b/gi, "")
        .replace(/(?:~|\$HOME)?\/(?:[\w.@-]+\/)+[\w.@-]*/g, "")
        .replace(/#\d+/g, "").replace(/`/g, "")
        .replace(/\(\s*\)/g, "").replace(/\s+([,.;:])/g, "$1").replace(/\s+/g, " ").trim();
    if (!cleaned || /^[-–—.,;:\s]*$/.test(cleaned))
        return null;
    const chars = Array.from(cleaned);
    if (chars.length <= max)
        return cleaned;
    const cut = chars.slice(0, max - 1).join(""), space = cut.lastIndexOf(" ");
    return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, "") + "…";
}
const H = "[^\\S\\n\\r\\u2028\\u2029]";
const label = (name: string, flags: string) => new RegExp(`^${H}*[-*]?${H}*\\**${name}\\**${H}*[:\\-–—]${H}*\\**${H}*(.*)$`, flags);
const PAUSED = /^(paused|parked|on hold)\b/;
export function parseAnswer(body: string): CheckinAnswer {
    const field = (name: string) => {
        const m = body.match(label(name, "im"));
        return m ? m[1].replace(/^\*+|\*+$/g, "").trim() || null : null;
    };
    const raw = (field("status") ?? "").toLowerCase();
    const waiting = body.match(label(String.raw `waiting\s+on\s+owner`, "im"))?.[1].replace(/^\*+|\*+$/g, "").trim();
    const extra = waiting ? { waitingOnOwner: waiting } : {};
    const status: CheckinStatus = /^(finished|done|complete)/.test(raw) ? "finished" : /^blocked/.test(raw) ? "blocked"
        : /^waiting/.test(raw) || PAUSED.test(raw) ? "waiting" : /^working/.test(raw) ? "working" : /^standing\b/.test(raw) ? "standing" : "unclear";
    let blocked = field("blocked");
    if (blocked && EMPTY.test(blocked))
        blocked = null;
    let done = field("done");
    const pause = PAUSED.test(raw) ? field("status")!.replace(/^\**(paused|parked|on hold)\b[\s\-–—:,;.(]*/i, "").replace(/\)\s*$/, "").trim() : null;
    const said = field("next");
    const next = pause === null || (said && !/^(no|none|nothing|n\/a|-)\b/i.test(said)) ? said : `paused${pause ? `: ${pause}` : ""}`;
    let kept = field("kept");
    if (kept && /^(no|none|nothing|not yet|n\/a|-)\b\.?$/i.test(kept))
        kept = null;
    if (status === "unclear" && !done && !next)
        done = body.split("\n").find(line => line.trim())?.trim() ?? null;
    if (status === "standing") {
        const inline = field("status")!.replace(/^\**standing\b[\s\-–—:,;.(]*/i, "").replace(/\)\s*$/, "").trim();
        return { status, done, next, blocked, kept, ...extra, reason: inline || field("standing") || field("reason") || next || done || null };
    }
    return { status, done, next, blocked, kept, ...extra };
}
export type Verdict = "verified" | "unverified" | "remaining";
export type Evidence = {
    status: CheckinStatus;
    asked: string | null;
    delivered: string | null;
    verified: string | null;
    left: string | null;
    blocked: string | null;
    leftNil: boolean;
    unparseable: string[];
};
const EMPTY = /^((no|none|nothing|nothing left|nothing remains|n\/a)\b|[-–—])\.?$/i;
const NOT_DELIVERED = /\b(only )?(in|on) (my|its|the|a|their) (own |feature |work |worktree )?branch\b|\bnot (yet )?(merged|deployed|live|pushed|verified|tested|sent|done|finished)\b|\bunmerged\b|\bawaiting\b|\bpending\b|\bdraft\b|\bneeds? (a |to be )?(review|merged?|deploy(ed)?|approv)|\buntil\b[^.]*\b(merge|deploy|review)/i;
const PUSHED_ONLY = /\borigin\/|(^|\s)@[0-9a-f]{7,40}\b|\b(on|in|to) (origin\/)?[\w.-]+\/|\bpushed\b[^.]*\b[\w.-]+\/[\w./-]+|\b(worktree|locally|local copy|scratch|on my machine)\b/i;
const DELIVERED = /\b(merged|deployed|live|sent|saved|published|posted|released|shipped|installed|delivered|uploaded|filed)\b|\b(to|into|on|in) main\b/i;
const WAITS = /\bwaiting (for|on)\b|\baccepted\b[^.]*\bmerge\b/i;
const NOT_VERIFIED = /\b(untested|unverified|not (yet )?(tested|verified|checked|confirmed)|haven'?t|have not|hasn'?t|has not|didn'?t|did not|couldn'?t|could not|unable|will|once (it'?s |it is |this is |that'?s )?deployed|after [\w.-]+ deploys?|tbd|todo|not yet)\b|\b(going to|plan(ning)? to|needs? to|to) (check|verify|test|confirm)\b[^.]*\bafter (the )?deploy|\bafter (the )?deploy(ment)?\b[^.]*\b(going to|plan(ning)? to|needs? to|to) (check|verify|test|confirm)\b/i;
const quote = (m: RegExpMatchArray | null) => m ? `"${m[0].trim().slice(0, 60)}"` : "";
const STARTS_NIL = /^(no|none|nothing)(\s*[.,;:!—–-]|\s+(for|is|from|on|left|else|more|remains|that)\b)/i;
const OTHERS = /\b(siteowner|resident|reviewer|reviewer|review|approval|owner|merge and deploy|merges?|deploys?)\b|\bwaiting\b/i;
export function parseEvidence(body: string): Evidence {
    const a = parseAnswer(body);
    const values = (name: string) => [...body.matchAll(label(name, "gim"))]
        .map(m => m[1].replace(/^\*+|\*+$/g, "").trim());
    const unparseable = ["Status", "Asked", "Delivered", "Verified", "Left"].filter(name => { const v = values(name); return v.length > 1 || v[0] === ""; });
    const field = (name: string) => { const v = values(name); return v.length === 1 && v[0] && !EMPTY.test(v[0]) ? v[0] : null; };
    const left = values("left"), leftNil = left.length === 1 && EMPTY.test(left[0]);
    return { status: a.status, asked: field("asked"), delivered: field("delivered"), verified: field("verified"), left: field("left"), blocked: a.blocked, leftNil, unparseable };
}
export function judgeEvidence(e: Evidence): {
    verdict: Verdict;
    status: CheckinStatus;
    next: string | null;
    blocked: string | null;
    reason: string | null;
} {
    if (e.status === "finished" && e.unparseable.length) {
        const reason = `${e.unparseable.join(", ")} ${e.unparseable.length > 1 ? "are" : "is"} blank or repeated: write each label once, with its value on the same line`;
        return { verdict: "unverified", status: "working", next: `finish and show it: ${reason}`, blocked: null, reason };
    }
    const unclearLeft = e.status === "finished" && !!e.left && STARTS_NIL.test(e.left);
    const finishBlocked = e.status === "finished" && !(e.left && !unclearLeft) && !!e.blocked;
    if (e.status !== "finished" || (e.left && !unclearLeft) || finishBlocked) {
        const left = e.left ?? null;
        const waiting = e.status === "waiting" || e.status === "blocked" || (!!left && OTHERS.test(left)) || finishBlocked;
        return { verdict: "remaining", status: e.status === "blocked" ? "blocked" : waiting ? "waiting" : "working",
            next: waiting ? null : left, blocked: waiting ? (e.blocked ?? left) : e.blocked,
            reason: finishBlocked ? `blocked: ${e.blocked}` : left ? `left: ${left}` : null };
    }
    if (e.delivered && WAITS.test(e.delivered))
        return { verdict: "remaining", status: "waiting", next: null, blocked: e.delivered, reason: `waits: ${e.delivered}` };
    const open = e.delivered ? `${e.delivered} ${e.verified ?? ""}`.match(NOT_DELIVERED) : null, pushed = e.delivered?.match(PUSHED_ONLY) ?? null;
    const unverified = e.verified?.match(NOT_VERIFIED) ?? null;
    const reason = !e.asked ? "it did not say what it was asked to do" : !e.delivered ? "it did not say what it delivered"
        : open ? `the delivery is not complete yet: it says ${quote(open)}`
            : pushed ? `the delivery is not complete yet: ${quote(pushed)} is only pushed work. This check counts a merge, deploy, send or save, never a push; if pushing was the whole job, say so to Resident`
                : !DELIVERED.test(e.delivered) ? "the delivery is not complete yet: Delivered names no delivery (merged, deployed, live, sent, saved, published …)"
                    : !e.verified ? "nothing was verified: there is no Verified line"
                        : unverified ? `nothing was verified: the Verified line says ${quote(unverified)}`
                            : !e.left && !e.leftNil ? "there is no Left line: write Left: nothing on the same line, or what is still left and who must do it"
                                : unclearLeft ? `Left starts with "${e.left!.match(STARTS_NIL)![1]}" but goes on: ${quote(e.left!.match(/^.*/))}. If nothing is left, write Left: nothing on its own and put the explanation under Delivered; if something is left, say what and who must do it` : null;
    if (reason)
        return { verdict: "unverified", status: "working", next: `finish and show it: ${reason}`, blocked: null, reason };
    return { verdict: "verified", status: "finished", next: null, blocked: null, reason: null };
}
type Candidate = {
    handle: string;
    display_name: string | null;
    machine: string;
    harness: string;
    session_uuid: string;
    purpose: string | null;
    last_at: string;
};
type Ask = {
    cycle_id: number;
    handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
    message_id: number;
    wake_request_id: number | null;
    asked_at: number;
    reply_message_id: number | null;
    replied_at: number | null;
    status: string | null;
    done: string | null;
    next: string | null;
    blocked: string | null;
    kept: string | null;
    waiting_on_siteowner?: string | null;
    nudge: string | null;
    quiet_since_last: number;
    unchanged_facts?: string | null;
    kind: "evidence" | "carried" | null;
    claimed: string | null;
    verdict: Verdict | null;
    evidence_json: string | null;
    stall_count: number;
    was_next: string | null;
};
type Cycle = {
    id: number;
    started_at: number;
    closes_at: number;
    closed_at: number | null;
    asked: number;
    answered: number;
    unchanged_standing: number;
    unchanged_waiting: number;
    digest_signature: string | null;
    digest_outcome: string | null;
    notice_id: string | null;
    skipped_json?: string | null;
};
export type Skipped = {
    handle: string;
    name: string;
    reason: "subscription";
    lane: string;
    why: string;
};
const residentHandle = (db: DB): string | null => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
    ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
    } | undefined)?.handle ?? null : null;
export function activeAgents(db: DB, config: Pick<FleetCheckinConfig, "activeHours" | "maxAgents" | "sender"> & Partial<Pick<FleetCheckinConfig, "unchangedSkip">>, now: number): Candidate[] {
    const since = new Date(now - config.activeHours * 3600000).toISOString(), resident = residentHandle(db);
    const publicAgent = tableExists(db, "incognito_chats") ? "AND NOT EXISTS (SELECT 1 FROM incognito_chats i WHERE i.handle=a.handle)" : "";
    const knownQuiet = config.unchangedSkip && tableExists(db, "fleet_checkin_asks") ? ` OR EXISTS (
    SELECT 1 FROM fleet_checkin_asks k WHERE k.handle=a.handle AND k.machine=a.machine AND k.harness=a.harness
      AND lower(k.session_uuid)=lower(a.session_uuid) AND k.status IN ('standing','waiting') AND k.reply_message_id IS NOT NULL
      AND k.cycle_id=(SELECT MAX(last.cycle_id) FROM fleet_checkin_asks last WHERE last.handle=a.handle AND last.reply_message_id IS NOT NULL))` : "";
    const rows = db.prepare(`SELECT a.handle, a.display_name, a.machine, a.harness, a.session_uuid, a.purpose, MAX(s.last_at) last_at
    FROM ledger_agents a JOIN machines m ON m.name=a.machine JOIN sessions s ON s.session_uuid=a.session_uuid AND s.machine_id=m.id
    WHERE a.external=0 AND a.harness IN ('codex','claude-code') AND a.session_uuid IS NOT NULL AND (s.last_at>=?${knownQuiet})
      ${publicAgent} AND NOT EXISTS (SELECT 1 FROM ignored_sessions i WHERE i.machine=a.machine AND i.session_uuid=a.session_uuid)
    GROUP BY a.handle ORDER BY last_at DESC`).all(since) as Candidate[];
    return rows.filter(r => r.handle !== resident && r.handle !== config.sender && !["human", "earmark", "all", "siteowner"].includes(r.handle)).slice(0, config.maxAgents);
}
const lastActivity = (db: DB, a: {
    machine: string;
    session_uuid: string;
}): number => {
    const row = db.prepare(`SELECT MAX(s.last_at) last_at FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.session_uuid=?`)
        .get(a.machine, a.session_uuid) as {
        last_at: string | null;
    } | undefined;
    return row?.last_at ? Date.parse(row.last_at) : 0;
};
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const INVENTORY_FRESH_MS = 15 * 60000;
const LANE_WHY: Record<string, string> = { quota_exhausted: "out of quota", logged_out: "logged out", ambiguous: "blocked" };
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export function laneProblems(db: DB, now: number): (a: {
    machine: string;
    harness: string;
}) => {
    lane: string;
    why: string;
} | null {
    let lanes: ReturnType<typeof deviceStatuses> = [];
    try {
        lanes = deviceStatuses(db, now);
    }
    catch { }
    return a => {
        const provider = providerForHarness(a.harness), lane = provider ? lanes.find(l => l.machine === a.machine && l.provider === provider) ?? null : null;
        const pools = provider === "antigravity" ? antigravityPools(db, a.machine, now) : null;
        const kind = lane ? assessResidentLane({ machine: a.machine, harness: a.harness }, lane, null, null, pools)?.kind : undefined;
        return kind && LANE_WHY[kind] ? { lane: `${titleCase(a.machine)} ${titleCase(provider!)}`, why: LANE_WHY[kind] } : null;
    };
}
export function checkinTargets(db: DB, config: Pick<FleetCheckinConfig, "activeHours" | "maxAgents" | "sender"> & Partial<Pick<FleetCheckinConfig, "unchangedSkip" | "idleAskHours">>, now: number): {
    ask: Candidate[];
    skipped: Skipped[];
} {
    const inventories = new Map<string, Array<Record<string, unknown>> | null>();
    const panes = (machine: string) => {
        if (!inventories.has(machine)) {
            const row = tableExists(db, "tmux_inventory") ? db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE").get(machine) as {
                panes_json: string;
                updated_at: string;
            } | undefined : undefined;
            let list: unknown = null;
            if (row && now - Date.parse(row.updated_at) <= INVENTORY_FRESH_MS)
                try {
                    list = JSON.parse(row.panes_json);
                }
                catch { }
            inventories.set(machine, Array.isArray(list) ? list : null);
        }
        return inventories.get(machine) ?? [];
    };
    const live = (a: Candidate) => panes(a.machine).some(p => p && p.dead !== true && typeof p.session_uuid === "string" &&
        p.session_uuid.toLowerCase() === a.session_uuid.toLowerCase() && (!p.harness || p.harness === a.harness));
    const stopped = tableExists(db, "kills") ? db.prepare(`SELECT 1 FROM kills WHERE lower(machine)=lower(?) AND lower(session_uuid)=lower(?)
    AND status='done' AND done_at>=? LIMIT 1`) : null;
    const laneProblem = laneProblems(db, now);
    const ask: Candidate[] = [], skipped: Skipped[] = [];
    const lastStatus = tableExists(db, "fleet_checkin_asks") ? db.prepare(`SELECT status FROM fleet_checkin_asks WHERE handle=? AND reply_message_id IS NOT NULL
    ORDER BY cycle_id DESC LIMIT 1`) : null;
    const idle: string[] = [];
    for (const a of activeAgents(db, config, now)) {
        if (!live(a) || stopped?.get(a.machine, a.session_uuid, a.last_at))
            continue;
        if (config.idleAskHours) {
            const since = lastRealWork(db, a);
            const status = (lastStatus?.get(a.handle) as {
                status: string | null;
            } | undefined)?.status;
            if (since !== null && now - since >= config.idleAskHours * 3600000 && status !== "waiting" && status !== "blocked") {
                idle.push(a.handle);
                continue;
            }
        }
        const problem = laneProblem(a);
        if (problem)
            skipped.push({ handle: a.handle, name: a.display_name?.trim() || a.handle, reason: "subscription", ...problem });
        else
            ask.push(a);
    }
    if (idle.length)
        console.info(`[fleet-checkin] not asked, no real work for ${config.idleAskHours} h: ${idle.map(h => "@" + h).join(", ")}`);
    return { ask, skipped };
}
export type WikiNudge = {
    kind: "read" | "write";
    line: string;
};
const NUDGE_COOLDOWN_MS = 86400000;
export function wikiNudge(db: DB, agent: {
    handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
}, now: number): WikiNudge | null {
    if (!tableExists(db, "knowledge_usage_daily"))
        return null;
    const askColumns = tableExists(db, "fleet_checkin_asks") ? (db.prepare("PRAGMA table_info(fleet_checkin_asks)").all() as {
        name: string;
    }[]).map(c => c.name) : [];
    const since = now - NUDGE_COOLDOWN_MS;
    if (askColumns.includes("nudge") && db.prepare("SELECT 1 FROM fleet_checkin_asks WHERE handle=? AND nudge IS NOT NULL AND asked_at>? LIMIT 1").get(agent.handle, since))
        return null;
    const registered = db.prepare("SELECT registered_at FROM ledger_agents WHERE handle=?").get(agent.handle) as {
        registered_at: string | null;
    } | undefined;
    const age = registered?.registered_at ? now - Date.parse(registered.registered_at) : 0;
    if (!(age >= 3600000))
        return null;
    const used = (operation: string, since: string) => !!db.prepare("SELECT 1 FROM knowledge_usage_daily WHERE actor=? AND attribution='registered_handle_claim' AND operation=? AND day>=? LIMIT 1").get(agent.handle, operation, since);
    if (!used("read", "")) {
        const page = tableExists(db, "ledger_references") ? db.prepare(`SELECT r.path FROM assignments a JOIN machines m ON a.session_id=m.id||':'||?||':'||?
      JOIN ledger_references r ON r.address='project:'||a.project_id WHERE m.name=?`).get(agent.harness, agent.session_uuid, agent.machine) as {
            path: string;
        } | undefined : undefined;
        if (page)
            return { kind: "read", line: `Your project's wiki page is "${page.path}". Worth a read if you haven't yet: GET /api/v1/ledger/knowledge/page?path=${encodeURIComponent(page.path)}` };
    }
    if (age < 86400000)
        return null;
    if (used("write", new Date(now - 7 * 86400000).toISOString().slice(0, 10)))
        return null;
    if (askColumns.includes("kept") && db.prepare("SELECT 1 FROM fleet_checkin_asks WHERE handle=? AND kept IS NOT NULL AND replied_at>? LIMIT 1").get(agent.handle, since))
        return null;
    return { kind: "write", line: "Nothing from you in the wiki this week. If your work produced a decision, procedure or gotcha someone else will need, add it to your project's page before you go idle, and name it on the Kept line." };
}
function questionBody(cycleId: number, sender: string, messageIdHint: string, previous: Ask | undefined, quietSince: boolean, nudge: string | null = null): string {
    return [
        `Check-in for Owner (Earmark fleet check-in ${cycleId}). Where do you stand?`,
        "Compare your work with the original instruction that started it (from Owner or your parent agent) and any later corrections. " +
            "Then answer in this thread with these four lines, written for Owner in plain English (no hashes, IDs, file paths or jargon):",
        "Status: working | waiting | blocked | finished | standing (a standing duty that should stay on, with the reason)",
        "Done: what you finished since the last check-in",
        "Next: your next concrete step, or what would make the result better",
        "Blocked: no, or what you need and from whom (say Owner if it is them)",
        "Waiting on Owner: yes or no, and what",
        "Kept (optional): the title of a wiki page you wrote or updated since the last check-in",
        ...(nudge ? ["", nudge] : []),
        ...(previous?.next && quietSince ? ["", `Last check-in you said your next step was: "${plain(previous.next, 200)}". Your session has been quiet since. If something stopped you, say what.`] : []),
        "",
        `Reply: POST /api/v1/ledger/messages {"from":"<your-handle>","session":"<your-session-id>","to":"${sender}","kind":"answer","reply_to":${messageIdHint},"body":"Status: …\\nDone: …\\nNext: …\\nBlocked: …\\nWaiting on Owner: …\\nKept: …"}`,
        "Then, if your task is not finished and nothing blocks you, carry on with that next step now, within what you were already asked to do. " +
            "This check-in is not a new assignment and grants no new permission: payments and anything outside your task still need Owner.",
    ].join("\n");
}
function evidenceBody(cycleId: number, sender: string, messageIdHint: string, previous: Ask | undefined, nudge: string | null = null): string {
    const shortfall = previous?.verdict === "unverified" || previous?.verdict === "remaining"
        ? plain(previous.verdict === "remaining" ? previous.next ?? previous.blocked : previous.next, 200) : null;
    return [
        `Check-in for Owner (Earmark fleet check-in ${cycleId}). You said your work is finished. Show it, against the original instruction.`,
        "Before answering, run this local check for temporary helpers if the script is installed. Keep the output private. Detached session matches may be intentional and do not prove ownership. " +
            "Leave agent tools, services and uncertain cases alone. Only for your own known temporary jobs that are done, use kill-guard with a dry run first, never an override. " +
            "The report gives no permission to stop anything.",
        '"$(cat ~/.earmark/node-path)" "$(cat ~/.earmark/repo-path)/scripts/session-helpers.mjs"',
        "Owner counts work as finished only when it is really finished: merged, deployed, verified live, sent or saved where it belongs, " +
            "not just done in your branch or waiting for someone. Re-read the instruction that started your work (from Owner or your parent agent) " +
            "and any later corrections, then answer in this thread with these lines, in plain English:",
        "Status: finished | working | waiting | blocked",
        "Asked: what the instruction asked for, in one sentence",
        "Delivered: exactly what you delivered and where (merged commit, deployed build, live address, file or page, message sent)",
        "Verified: how you checked it works or arrived (a test run, a live check, a read-back)",
        "Left: nothing (on its own), or what is still left and who must do it",
        ...(shortfall ? ["", `Last time this did not show the work finished (${shortfall}). If that is still true, finish it first.`] : []),
        ...(nudge ? ["", nudge] : []),
        "",
        `Reply: POST /api/v1/ledger/messages {"from":"<your-handle>","session":"<your-session-id>","to":"${sender}","kind":"answer","reply_to":${messageIdHint},"body":"Status: …\\nAsked: …\\nDelivered: …\\nVerified: …\\nLeft: …"}`,
        "If anything is left that is yours to do, do it now, within what you were already asked to do. " +
            "This check-in grants no new permission: payments and anything outside your task still need Owner.",
    ].join("\n");
}
const requestId = (key: string) => {
    const h = createHash("sha256").update("fleet-checkin:" + key).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const timeIn = (ms: number, zone: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone, hour12: false }).format(ms);
const dayIn = (ms: number, zone: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: zone }).format(ms);
export function missingReview(g: Pick<GoalLine, "lastReviewAt" | "gone">, at: number, zone: string): string {
    const last = g.lastReviewAt ? (at - g.lastReviewAt > 20 * 3600000 ? dayIn(g.lastReviewAt, zone) : timeIn(g.lastReviewAt, zone)) : null;
    if (g.gone)
        return `supervisor ${g.gone.handle} gone since ${dayIn(g.gone.since, zone)}${last ? ` (last review ${last})` : ""}; reviews are held until the job is rebound or the goal closed`;
    return last ? `no supervisor review since ${last}` : "no supervisor review yet";
}
type Entry = {
    name: string;
    status: CheckinStatus | "quiet" | "stalled";
    done: string | null;
    next: string | null;
    blocked: string | null;
    kept?: string | null;
    carriedAt?: number | null;
    waitingOnOwner?: string | null;
    newerStatus?: {
        at: number;
        text: string;
    } | null;
    stalls?: number;
    wasNext?: string | null;
    verdict?: Verdict | null;
    cards?: number[];
    staleCites?: Array<{
        id: number;
        state: string | null;
    }>;
};
export type ForYouLine = {
    id: number;
    name: string;
    reason: string;
};
export type GoalLine = {
    title: string;
    supervisor: string | null;
    reviewedAt: number | null;
    lastReviewAt?: number | null;
    gone?: {
        since: number;
        handle: string;
    } | null;
    counts: Array<[
        string,
        number
    ]>;
    attention: Array<{
        verdict: "waiting_on_owner" | "blocked";
        note: string;
    }>;
};
export function clip(text: string | null, max: number): string | null {
    if (!text)
        return null;
    const chars = Array.from(text);
    if (chars.length <= max)
        return text;
    const cut = chars.slice(0, max).join(""), stop = Math.max(...[". ", "! ", "? ", "; "].map(p => cut.lastIndexOf(p)));
    if (stop >= max * 0.4)
        return cut.slice(0, stop + 1).replace(/;$/, ".");
    const space = cut.lastIndexOf(" ");
    return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.…]+$/, "") + "…";
}
const need = (blocked: string | null) => blocked?.replace(/^(no|none|nothing)\s*[.,;:—–-]\s*/i, "").trim() || null;
const OWNER = String.raw `(?:siteowner|you|the\s+owner)\b`;
const NO_NEED = new RegExp(String.raw `\b(?:(?:nothing|no(?:\s+\w+){1,2})\s+(?:is\s+)?(?:needed|required|requested)\s+(?:from|of|by)\s+${OWNER}`
    + String.raw `|no(?:\s+\w+)?\s+(?:decision|action)s?\s+from\s+${OWNER}\s+(?:is\s+|are\s+)?(?:needed|required)\b`
    + String.raw `|no(?:\s+\w+)?\s+(?:decision|action)s?\s+(?:needs|for)\s+${OWNER}|nothing\s+for\s+${OWNER}|not\s+(?:on\s+|for\s+|waiting\s+on\s+)?${OWNER}`
    + String.raw `|${OWNER}\s+(?:has\s+no(?:\s+\w+)?\s+(?:decision|action)s?\b|need\s+not\b|needn.t\b|doesn.t\s+need\b|does\s+not\s+need\b))`
    + String.raw `(?![^.;!?\n]*\b(?:but|unless|until|yet|once|after|before)\b)`, "gi");
const EXCEPTION = /\b(except|apart from|other than|aside from|besides|save for)\b/i;
export function readWaiting(raw: string | null | undefined): {
    waiting: boolean;
    what: string | null;
} | null {
    const m = raw?.trim().match(/^(yes|no)\b[\s,:;.\-–—]*(.*)$/is);
    return m ? { waiting: m[1].toLowerCase() === "yes", what: m[2].trim() || null } : null;
}
export function waitsOnOwner(raw: string | null | undefined, blocked: string | null): boolean {
    return readWaiting(raw)?.waiting ?? asksOwner(blocked);
}
export function asksOwner(blocked: string | null): boolean {
    const n = need(blocked);
    if (!n)
        return false;
    const left = n.split(/(?<=[.;!?])\s+|\n/).map(s => EXCEPTION.test(s) ? s : s.replace(NO_NEED, "")).join(" ");
    return /\b(siteowner|you|owner)\b/i.test(left);
}
export function composeDigest(entries: Entry[], at: number, zone = "UTC", skipped: Skipped[] = [], goals: GoalLine[] = [], forYou: ForYouLine[] = [], retirements: {
    retired: RetiredLine[];
    wouldRetire: RetiredLine[];
} = { retired: [], wouldRetire: [] }, draftBlocked: {
    name: string;
    machine: string;
    minutes: number;
}[] = [], noSession: {
    name: string;
    machine: string;
    messages: number;
    minutes: number;
}[] = []): {
    body: string;
    signature: string;
    assistantSignature: string;
    forAssistant: string[];
    needsYou: boolean;
    faultLines: string[];
    faultKey: string;
} | null {
    const { retired, wouldRetire } = retirements;
    if (!entries.length && !skipped.length && !goals.length && !forYou.length && !retired.length && !wouldRetire.length && !draftBlocked.length && !noSession.length)
        return null;
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    const facts: unknown[] = sorted.map(e => [e.name, e.status, e.done, e.next, e.blocked, ...(e.kept ? [e.kept] : []),
        ...(e.stalls ? [["stalls", Math.min(e.stalls, 2)]] : []), ...(e.verdict ? [["verdict", e.verdict]] : []), ...(e.cards?.length ? [["cards", e.cards]] : []), ...(e.staleCites?.length ? [["stale_cites", e.staleCites]] : []),
        ...(e.newerStatus ? [["status", e.newerStatus.text]] : []), ...(e.waitingOnOwner ? [["waiting_on_siteowner", e.waitingOnOwner]] : [])]);
    if (skipped.length)
        facts.push(["skipped", ...[...skipped].sort((a, b) => a.name.localeCompare(b.name)).map(s => [s.name, s.lane, s.why])]);
    if (goals.length)
        facts.push(["goals", ...goals.map(g => [g.title, g.supervisor, g.counts, g.attention])]);
    if (forYou.length)
        facts.push(["for_you", ...forYou.map(q => [q.id, q.name, q.reason])]);
    if (retired.length)
        facts.push(["retired", ...retired.map(r => [r.name, r.delivered])]);
    if (wouldRetire.length)
        facts.push(["would_retire", ...wouldRetire.map(r => [r.name, r.delivered])]);
    if (draftBlocked.length)
        facts.push(["draft_blocked", ...[...draftBlocked].sort((a, b) => a.name.localeCompare(b.name)).map(d => [d.name, d.machine])]);
    if (noSession.length)
        facts.push(["no_session", ...[...noSession].sort((a, b) => a.name.localeCompare(b.name)).map(d => [d.name, d.machine])]);
    const signature = createHash("sha256").update(JSON.stringify(facts)).digest("hex");
    const answered = entries.filter(e => e.status !== "quiet" && e.status !== "stalled");
    const twice = (e: Entry) => (e.stalls ?? 0) >= 2 && ["stalled", "quiet", "working", "unclear"].includes(e.status);
    const needsOwner = sorted.filter(twice);
    const asksOwner = sorted.filter(e => !twice(e) && !e.newerStatus && waitsOnOwner(e.waitingOnOwner, e.blocked));
    const ask = (e: Entry) => { const what = readWaiting(e.waitingOnOwner)?.what; return (what && plain(what, 400)) || need(e.blocked) || "waiting on Owner, without saying what"; };
    const waitsOnCard = (e: Entry) => asksOwner.includes(e) && !!e.cards?.length;
    const card = (e: Entry) => `already in For you ${e.cards!.map(n => `#${n}`).join(", ")}: ${ask(e)}`;
    const line = (name: string, text: string | null, max: number) => `- ${name}${clip(text, max) ? `: ${clip(text, max)}` : ""}`;
    const who = (e: Entry) => e.newerStatus ? `${e.name} (status at ${timeIn(e.newerStatus.at, zone)})`
        : e.carriedAt ? `${e.name} (answer from ${timeIn(e.carriedAt, zone)})` : e.name;
    const said = (e: Entry, text: string | null) => e.newerStatus ? e.newerStatus.text : text;
    const block = (title: string, items: string[]) => items.length ? [title, ...items, ""] : [];
    const names = (list: {
        name: string;
    }[]) => list.map(e => e.name).join(", ");
    const rest = sorted.filter(e => !needsOwner.includes(e) && !asksOwner.includes(e));
    const verified = (e: Entry) => e.status === "finished" && e.verdict === "verified";
    const quiet = rest.filter(e => e.status === "quiet"), stalled = rest.filter(e => e.status === "stalled");
    const kept = sorted.filter(e => e.kept);
    const lanes = new Map<string, Skipped[]>();
    for (const s of [...skipped].sort((a, b) => a.name.localeCompare(b.name)))
        lanes.set(`${s.lane} ${s.why}`, [...(lanes.get(`${s.lane} ${s.why}`) ?? []), s]);
    const goalTitle = (g: GoalLine) => clip(g.title.replace(/\s*\([^()]*\)\s*$/, ""), 60)!;
    const verdictWords: Record<string, string> = { progressing: "progressing", blocked: "blocked", waiting_on_owner: "waiting on you", work_remaining: "work remaining", no_change: "no change" };
    const faultLines = [
        ...needsOwner.map(e => line(who(e), `stopped ${e.stalls} check-ins in a row before finishing${e.wasNext ? `; was on: ${e.wasNext}` : ""}`, 220)),
        ...goals.flatMap(g => g.attention.filter(a => a.verdict === "waiting_on_owner").map(a => line(goalTitle(g), plain(a.note, 400), 220))),
    ];
    const needsYou = [...faultLines,
        ...forYou.map(q => line(q.name, `urgent ${q.reason.replace("_", " ")} question, For you #${q.id} in Earmark`, 220))];
    const lines = [
        entries.length ? `Fleet check-in, ${timeIn(at, zone)}: ${answered.length} of ${entries.length} agents answered.`
            : `Fleet check-in, ${timeIn(at, zone)}: ${retired.length || wouldRetire.length ? "nobody needed asking." : "nobody could be asked."}`, "",
        ...block("Needs you", needsYou),
        ...block("Blocked or waiting", [
            ...asksOwner.map(e => line(who(e), said(e, waitsOnCard(e) ? card(e) : ask(e)), 120)),
            ...rest.filter(e => e.status === "blocked" || e.status === "waiting").map(e => line(who(e), said(e, need(e.blocked) ?? e.next), 120)),
            ...goals.flatMap(g => g.attention.filter(a => a.verdict === "blocked").map(a => line(goalTitle(g), plain(a.note, 400), 120)))
        ]),
        ...block("Working", rest.filter(e => e.status === "working" || e.status === "unclear" || e.status === "standing" || (e.status === "finished" && !verified(e)))
            .map(e => e.status === "finished" ? line(who(e), `says finished, evidence asked next${e.done ? `: ${e.done}` : ""}`, 100)
            : e.status === "standing" ? line(who(e), said(e, `standing duty${e.next ? `: ${e.next}` : ""}`), 100) : line(who(e), said(e, e.next ?? e.done), 100))),
        ...block("Finished", rest.filter(verified).map(e => line(who(e), e.done, 100))),
        ...block("Retired", retired.map(r => line(r.name, r.delivered, 100))),
        ...block("Would retire (dry run, nothing stopped)", wouldRetire.map(r => line(r.name, r.delivered, 100))),
        ...block("Goals", goals.map(g => line(goalTitle(g), g.reviewedAt === null
            ? missingReview(g, at, zone)
            : `${g.counts.map(([v, n]) => `${n} ${verdictWords[v] ?? v}`).join(", ")}${g.supervisor ? ` (${g.supervisor}, ${timeIn(g.reviewedAt, zone)})` : ""}`, 140))),
        ...(stalled.length ? [`Stalled (said they would carry on, quiet since): ${names(stalled)}.`] : []),
        ...(quiet.length ? [`No answer: ${names(quiet)}.`] : []),
        ...(lanes.size ? [`Can't answer, subscription: ${[...lanes].map(([why, list]) => `${names(list)} (${why})`).join("; ")}.`] : []),
        ...(draftBlocked.length ? [`Held by an unsent draft (not hearing wakes): ${draftBlocked.map(d => `${d.name} on ${d.machine}, ${d.minutes >= 120 ? `${Math.floor(d.minutes / 60)} h` : `${d.minutes} min`}`).join("; ")}.`] : []),
        ...(noSession.length ? [`Mail waiting with no live session: ${noSession.map(d => `${d.name} on ${d.machine}, ${d.messages} message${d.messages === 1 ? "" : "s"}, ${d.minutes >= 120 ? `${Math.floor(d.minutes / 60)} h` : `${d.minutes} min`}`).join("; ")}.`] : []),
        ...(kept.length ? ["", `Wiki: ${kept.map(e => `${e.name} kept "${e.kept}"`).join("; ")}.`] : []),
    ];
    let body = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (Array.from(body).length > 3400)
        body = Array.from(body).slice(0, 3380).join("").replace(/\n[^\n]*$/, "") + "\n…and more in Earmark.";
    const stale = (e: Entry) => e.staleCites?.length
        ? ` (cites ${e.staleCites.map(c => `For you #${c.id}, which ${c.state === null ? "does not exist" : `is ${c.state}`}`).join("; ")})` : "";
    const forAssistant = asksOwner.filter(e => !waitsOnCard(e)).map(e => `${e.name}: ${clip(ask(e), 300)}${stale(e)}`);
    const actionable = (e: Entry) => e.status === "blocked" || e.status === "waiting" || e.status === "unclear" || !!need(e.blocked) ||
        asksOwner.includes(e) || needsOwner.includes(e);
    const assistantFacts: unknown[] = sorted.map(e => [e.name, e.status, e.verdict ?? null, Math.min(e.stalls ?? 0, 2),
        ...(actionable(e) ? [need(e.blocked) ?? e.next, readWaiting(e.waitingOnOwner)?.waiting ?? null, readWaiting(e.waitingOnOwner)?.what ?? null,
            e.newerStatus?.text ?? null, e.cards ?? [], e.staleCites ?? [], e.status === "unclear" ? e.done : null] : [])]);
    assistantFacts.push(["skipped", ...[...skipped].sort((a, b) => a.name.localeCompare(b.name)).map(s => [s.name, s.lane, s.why])], ["goals", ...goals.map(g => [g.title, g.reviewedAt === null, g.attention])], ["for_you", ...forYou.map(q => [q.id, q.reason])], ["retired", ...retired.map(r => r.name)], ["would_retire", ...wouldRetire.map(r => r.name)], ["draft_blocked", ...[...draftBlocked].sort((a, b) => a.name.localeCompare(b.name)).map(d => [d.name, d.machine])], ["no_session", ...[...noSession].sort((a, b) => a.name.localeCompare(b.name)).map(d => [d.name, d.machine])], ["for_assistant", forAssistant]);
    const assistantSignature = createHash("sha256").update(JSON.stringify(assistantFacts)).digest("hex");
    return { body, signature, assistantSignature, forAssistant, needsYou: needsYou.length > 0, faultLines,
        faultKey: createHash("sha256").update(JSON.stringify([needsOwner.map(e => e.name), goals.flatMap(g => g.attention.filter(a => a.verdict === "waiting_on_owner").map(() => goalTitle(g)))])).digest("hex").slice(0, 24) };
}
export function unappliedForAssistant(cards: UnappliedForYou[], now: number): {
    line: string;
    key: unknown[];
} | null {
    if (!cards.length)
        return null;
    const sensitive = (c: UnappliedForYou) => FOR_YOU_SENSITIVE.includes(c.reason);
    const ordered = [...cards.filter(sensitive), ...cards.filter(c => !sensitive(c))];
    const oldest = Math.max(...cards.map(c => now - c.answeredAt));
    const hours = Math.floor(oldest / 3600000);
    const age = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} h`;
    const ids = ordered.slice(0, 8).map(c => `#${c.id}${sensitive(c) ? ` ${c.reason.replace("_", " ")}` : ""}`).join(", ") + (ordered.length > 8 ? ", …" : "");
    return { line: `Answered, not applied yet: ${cards.length} For you card${cards.length === 1 ? "" : "s"}, oldest ${age} (${ids}). ` +
            `The asker marks it applied or resolved; you do when the next step is yours (GET /api/v1/ledger/for-you/health).`,
        key: ["unapplied", cards.map(c => c.id).sort((a, b) => a - b)] };
}
const GOAL_WINDOW_MS = 2 * 3600000;
function supervisorJobs(db: DB, goalId: string): Array<{
    jobId: string;
    periodMs: number;
}> {
    if (!tableExists(db, "autonomy_job_revisions") || !tableExists(db, "autonomy_jobs"))
        return [];
    const rows = db.prepare(`SELECT j.job_id, r.schedule_json FROM autonomy_jobs j JOIN autonomy_job_revisions r
    ON r.job_id=j.job_id AND r.revision=j.current_revision WHERE r.goal_id=? AND r.enabled=1 AND r.launch_json IS NULL`).all(goalId) as Array<{
        job_id: string;
        schedule_json: string;
    }>;
    return rows.flatMap(r => {
        try {
            const s = JSON.parse(r.schedule_json);
            const periodMs = s?.kind === "interval" && Number.isFinite(s.seconds) && s.seconds > 0 ? s.seconds * 1000 : s?.kind === "daily" ? 86400000 : null;
            return periodMs ? [{ jobId: r.job_id, periodMs }] : [];
        }
        catch {
            return [];
        }
    });
}
export function goalInDigest(db: DB, goalId: string): boolean {
    if (!tableExists(db, "autonomy_goal_revisions"))
        return false;
    const active = db.prepare(`SELECT 1 FROM autonomy_goals g JOIN autonomy_goal_revisions r ON r.goal_id=g.goal_id AND r.revision=g.current_revision
    WHERE g.goal_id=? AND r.state='active'`).get(goalId);
    return !!active && supervisorJobs(db, goalId).length > 0;
}
export function supervisedGoals(db: DB, now: number): GoalLine[] {
    if (!tableExists(db, "autonomy_goal_revisions") || !tableExists(db, "autonomy_job_runs"))
        return [];
    const goals = db.prepare(`SELECT r.goal_id, r.title FROM autonomy_goals g JOIN autonomy_goal_revisions r ON r.goal_id=g.goal_id AND r.revision=g.current_revision
    WHERE r.state='active' ORDER BY r.title`).all() as Array<{
        goal_id: string;
        title: string;
    }>;
    const nameOf = db.prepare("SELECT COALESCE(NULLIF(TRIM(display_name),''), handle) name FROM ledger_agents WHERE handle=?");
    return goals.flatMap((g): GoalLine[] => {
        const jobs = supervisorJobs(db, g.goal_id);
        if (!jobs.length)
            return [];
        const ids = jobs.map(j => j.jobId), marks = ids.map(() => "?").join(",");
        const window = Math.max(GOAL_WINDOW_MS, 2 * Math.min(...jobs.map(j => j.periodMs)));
        const run = db.prepare(`SELECT outcome_json, updated_at FROM autonomy_job_runs WHERE goal_id=? AND job_id IN (${marks}) AND state='settled' AND updated_at>=?
      ORDER BY updated_at DESC LIMIT 1`).get(g.goal_id, ...ids, new Date(now - window).toISOString()) as {
            outcome_json: string | null;
            updated_at: string;
        } | undefined;
        let findings: {
            decisions?: Array<{
                verdict: string;
                note: string;
            }>;
            reportedBy?: string;
        } | undefined;
        try {
            findings = run?.outcome_json ? JSON.parse(run.outcome_json).findings : undefined;
        }
        catch { }
        if (!run || !findings || !Array.isArray(findings.decisions)) {
            const last = db.prepare(`SELECT max(updated_at) at FROM autonomy_job_runs WHERE goal_id=? AND job_id IN (${marks}) AND state='settled'`).get(g.goal_id, ...ids) as {
                at: string | null;
            };
            const gone = tableExists(db, "autonomy_supervisor_gone") ? db.prepare(`SELECT opened_at, handle FROM autonomy_supervisor_gone
        WHERE job_id IN (${marks}) AND closed_at IS NULL ORDER BY opened_at LIMIT 1`).get(...ids) as {
                opened_at: string;
                handle: string;
            } | undefined : undefined;
            return [{ title: g.title, supervisor: null, reviewedAt: null, lastReviewAt: last.at ? Date.parse(last.at) : null,
                    gone: gone ? { since: Date.parse(gone.opened_at), handle: (nameOf.get(gone.handle) as {
                            name: string;
                        } | undefined)?.name ?? gone.handle } : null, counts: [], attention: [] }];
        }
        const counts = new Map<string, number>();
        for (const d of findings.decisions)
            counts.set(d.verdict, (counts.get(d.verdict) ?? 0) + 1);
        const supervisor = findings.reportedBy ? (nameOf.get(findings.reportedBy) as {
            name: string;
        } | undefined)?.name ?? findings.reportedBy : null;
        return [{ title: g.title, supervisor, reviewedAt: Date.parse(run.updated_at), counts: [...counts].sort(([a], [b]) => a.localeCompare(b)),
                attention: findings.decisions.filter((d): d is {
                    verdict: "waiting_on_owner" | "blocked";
                    note: string;
                } => d.verdict === "waiting_on_owner" || d.verdict === "blocked").map(d => ({ verdict: d.verdict, note: d.note })) }];
    });
}
export type FleetCheckinPassResult = {
    started: number | null;
    asked: string[];
    carried: string[];
    skipped: string[];
    collected: string[];
    closed: number | null;
    digest: string | null;
    held: string | null;
    retire?: RetireStepResult;
    idleRetire?: RetireStepResult;
};
type PassOptions = {
    config: FleetCheckinConfig;
    hubMachine: string;
    now?: number;
    notify?: OwnerNotification;
    wake?: typeof queuePlatformWake;
    zone?: string;
    mark?: (part: CloseStep) => void;
};
export type CloseStep = "answers" | "retire" | "digest" | "context" | "send" | "assistant" | "record";
export type CheckinPhase = "gate" | "targets" | "ask" | "collect" | "close";
export function runFleetCheckinPass(db: DB, options: PassOptions): FleetCheckinPassResult {
    const steps = passSteps(db, options, true);
    for (;;) {
        const step = steps.next();
        if (step.done)
            return step.value;
    }
}
export type CheckinPhaseTiming = {
    sync_ms: number;
    wall_ms: number;
};
export type CheckinPassTiming = {
    phases: Partial<Record<CheckinPhase, CheckinPhaseTiming>>;
    slices: number;
    max_slice_ms: number;
};
export async function runFleetCheckinPassAsync(db: DB, options: PassOptions & {
    sliceMs?: number;
    clock?: () => number;
    yieldNow?: () => Promise<void>;
    onYield?: (phase: CheckinPhase) => void;
    perf?: (line: string) => void;
}): Promise<FleetCheckinPassResult> {
    const clock = options.clock ?? (() => performance.now()), sliceMs = options.sliceMs ?? 50;
    const yieldNow = options.yieldNow ?? (() => new Promise<void>(resolve => setImmediate(resolve)));
    const timing: CheckinPassTiming = { phases: {}, slices: 1, max_slice_ms: 0 };
    const closeSteps: Partial<Record<CloseStep, number>> = {};
    let partFrom = clock();
    const steps = passSteps(db, { ...options, mark: part => { const at = clock(); closeSteps[part] = (closeSteps[part] ?? 0) + (at - partFrom); partFrom = at; } }, false);
    let phase: CheckinPhase = "gate", phaseStarted = clock(), sliceStarted = phaseStarted, mark = phaseStarted;
    const row = (p: CheckinPhase) => timing.phases[p] ??= { sync_ms: 0, wall_ms: 0 };
    row(phase);
    let result: FleetCheckinPassResult;
    for (;;) {
        partFrom = clock();
        const step = steps.next(), at = clock();
        row(phase).sync_ms += at - mark;
        mark = at;
        timing.max_slice_ms = Math.max(timing.max_slice_ms, at - sliceStarted);
        if (step.done) {
            row(phase).wall_ms += at - phaseStarted;
            result = step.value;
            break;
        }
        if (step.value !== phase) {
            row(phase).wall_ms += at - phaseStarted;
            phase = step.value;
            phaseStarted = at;
            row(phase);
        }
        if (at - sliceStarted >= sliceMs) {
            try {
                options.onYield?.(phase);
            }
            catch { }
            await yieldNow();
            sliceStarted = mark = clock();
            timing.slices++;
        }
    }
    if (options.perf && (result.started !== null || result.collected.length || result.closed !== null || timing.max_slice_ms >= 100)) {
        const round = (n: number) => Math.round(n);
        const phases = Object.fromEntries(Object.entries(timing.phases).map(([p, t]) => [p, { sync_ms: round(t!.sync_ms), wall_ms: round(t!.wall_ms) }]));
        try {
            options.perf(`earmark perf: checkin ${JSON.stringify({ phases, slices: timing.slices, max_slice_ms: round(timing.max_slice_ms),
                started: result.started, asked: result.asked.length, carried: result.carried.length, collected: result.collected.length, closed: result.closed,
                ...(Object.keys(closeSteps).length ? { close_steps: Object.fromEntries(Object.entries(closeSteps).map(([p, ms]) => [p, round(ms!)])) } : {}) })}`);
        }
        catch { }
    }
    return result;
}
function* passSteps(db: DB, options: PassOptions, atomicOpen: boolean): Generator<CheckinPhase, FleetCheckinPassResult, void> {
    ensureSchema(db);
    const now = options.now ?? Date.now(), config = options.config, wake = options.wake ?? queuePlatformWake;
    const result: FleetCheckinPassResult = { started: null, asked: [], carried: [], skipped: [], collected: [], closed: null, digest: null, held: null };
    let open = db.prepare("SELECT * FROM fleet_checkin_cycles WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1").get() as Cycle | undefined;
    if (!open) {
        const last = db.prepare("SELECT * FROM fleet_checkin_cycles ORDER BY id DESC LIMIT 1").get() as Cycle | undefined;
        if (last && now - last.started_at < config.everyMinutes * 60000)
            return result;
        const sender = config.sender ? db.prepare("SELECT handle,machine,external FROM ledger_agents WHERE handle=?").get(config.sender) as {
            handle: string;
            machine: string;
            external: number;
        } | undefined : undefined;
        if (!sender || sender.machine !== options.hubMachine || sender.external !== 0) {
            result.held = "sender_unregistered";
            return result;
        }
        yield "targets";
        const opening = startCycle(db, config, sender.handle, now, wake, result);
        open = (atomicOpen ? db.transaction(() => drain(opening))() : yield* opening) ?? undefined;
        if (!open)
            return result;
    }
    yield* collect(db, open, now, result);
    const pending = (db.prepare("SELECT count(*) n FROM fleet_checkin_asks WHERE cycle_id=? AND reply_message_id IS NULL").get(open.id) as {
        n: number;
    }).n;
    if (pending > 0 && now < open.closes_at)
        return result;
    yield "close";
    yield* closeCycle(db, open, now, options, result);
    return result;
}
function drain<T>(steps: Generator<CheckinPhase, T, void>): T {
    for (;;) {
        const step = steps.next();
        if (step.done)
            return step.value;
    }
}
function* startCycle(db: DB, config: FleetCheckinConfig, sender: string, now: number, wake: typeof queuePlatformWake, result: FleetCheckinPassResult): Generator<CheckinPhase, Cycle | null, void> {
    const { ask: candidates, skipped } = checkinTargets(db, config, now);
    yield "ask";
    const previousAsk = db.prepare(`SELECT * FROM fleet_checkin_asks WHERE handle=? AND reply_message_id IS NOT NULL ORDER BY cycle_id DESC LIMIT 1`);
    const lastQuestion = db.prepare("SELECT asked_at FROM fleet_checkin_asks WHERE handle=? AND (kind IS NULL OR kind!='carried') ORDER BY cycle_id DESC LIMIT 1");
    const latestAsk = db.prepare(`SELECT * FROM fleet_checkin_asks WHERE handle=? ORDER BY cycle_id DESC LIMIT 1`);
    const id = db.transaction(() => Number(db.prepare("INSERT INTO fleet_checkin_cycles(started_at,closes_at) VALUES(?,?)").run(now, now + config.answerMinutes * 60000).lastInsertRowid))();
    for (const agent of candidates) {
        db.transaction(() => {
            const previous = previousAsk.get(agent.handle) as Ask | undefined, latest = latestAsk.get(agent.handle) as Ask | undefined;
            const activity = lastActivity(db, agent);
            const quietSince = previous ? (config.unchangedSkip ? quietAfterAnswer(db, previous, activity, now)
                : activity <= (previous.replied_at ?? 0) + STILL_ACTIVE_MS) : false;
            if (previous?.verdict === "verified" && sameAnswerSession(previous, agent) &&
                (config.unchangedSkip ? quietSince && factsStand(db, previous, agent) : quietSince))
                return;
            const evidence = previous?.claimed === "finished" && previous.verdict !== "verified";
            const stalled = quietSince && previous?.status === "working";
            const stallCount = stalled ? (latest?.stall_count ?? 0) + 1 : 0;
            const unchangedState = config.unchangedSkip && ["standing", "waiting"].includes(previous?.status ?? "");
            const carryQuiet = unchangedState && (quietSince || quietAfterAnswer(db, previous!, activity, now, true));
            const unchanged = unchangedState && !!previous?.unchanged_facts &&
                carryable(previous, previous, carryQuiet ? previous.replied_at! : activity, now, { ...config, refreshHours: Infinity }, agent) &&
                now - Math.max(previous.replied_at!, (lastQuestion.get(agent.handle) as {
                    asked_at: number;
                }).asked_at) < config.reconcileHours * 3600000 &&
                !((latest?.stall_count ?? 0) > 0) && carryQuiet && factsStand(db, previous, agent);
            if (!evidence && !stalled && (unchanged || (!unchangedState && config.quietSkip && carryable(previous, latest, lastActivity(db, agent), now, config, agent)))) {
                db.prepare(`INSERT INTO fleet_checkin_asks(cycle_id,handle,machine,harness,session_uuid,message_id,wake_request_id,asked_at,reply_message_id,replied_at,
          status,done,next,blocked,quiet_since_last,kind,claimed,stall_count,waiting_on_siteowner,verdict,evidence_json) VALUES(?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,0,'carried',?,0,?,?,?)`).run(id, agent.handle, agent.machine, agent.harness, agent.session_uuid, previous!.message_id, now, previous!.reply_message_id, previous!.replied_at, previous!.status, previous!.done, previous!.next, previous!.blocked, previous!.claimed, previous!.waiting_on_siteowner ?? null, previous!.verdict, previous!.evidence_json);
                db.prepare("UPDATE fleet_checkin_asks SET unchanged_facts=? WHERE cycle_id=? AND handle=?")
                    .run(previous!.unchanged_facts ?? null, id, agent.handle);
                if (unchanged)
                    db.prepare(`UPDATE fleet_checkin_cycles SET unchanged_${previous!.status}=unchanged_${previous!.status}+1 WHERE id=?`).run(id);
                result.carried.push(agent.handle);
                return;
            }
            const messageId = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'question','message','','normal')")
                .run(sender, agent.handle).lastInsertRowid);
            const nudge = wikiNudge(db, agent, now);
            db.prepare("UPDATE ledger_messages SET body=? WHERE id=?").run(evidence ? evidenceBody(id, sender, String(messageId), previous, nudge?.line ?? null)
                : questionBody(id, sender, String(messageId), previous, stalled, nudge?.line ?? null), messageId);
            recordMessage(db, messageId, []);
            const request = wake(db, messageId, agent.handle);
            db.prepare(`INSERT INTO fleet_checkin_asks(cycle_id,handle,machine,harness,session_uuid,message_id,wake_request_id,asked_at,quiet_since_last,nudge,kind,stall_count,was_next)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, agent.handle, agent.machine, agent.harness, agent.session_uuid, messageId, request?.id ?? null, now, stalled ? 1 : 0, nudge?.kind ?? null, evidence ? "evidence" : null, stallCount, stalled ? plain(previous?.next ?? null, 400) : null);
            db.prepare("UPDATE fleet_checkin_asks SET unchanged_facts=? WHERE cycle_id=? AND handle=?")
                .run(unchangedFacts(db, agent), id, agent.handle);
            result.asked.push(agent.handle);
        })();
        yield "ask";
    }
    return db.transaction(() => {
        db.prepare("UPDATE fleet_checkin_cycles SET asked=?,skipped_json=? WHERE id=?").run(result.asked.length, skipped.length ? JSON.stringify(skipped) : null, id);
        result.skipped = skipped.map(s => s.handle);
        result.started = id;
        return db.prepare("SELECT * FROM fleet_checkin_cycles WHERE id=?").get(id) as Cycle;
    })();
}
function unchangedFacts(db: DB, a: {
    handle: string;
    machine: string;
    session_uuid: string;
}): string {
    const notSecondPass = (column: string) => tableExists(db, "second_pass_prompts")
        ? `AND NOT EXISTS (SELECT 1 FROM second_pass_prompts sp WHERE sp.message_id=${column})` : "";
    const mail = db.prepare(`WITH RECURSIVE checkin_mail(id) AS (
    SELECT message_id FROM fleet_checkin_asks WHERE handle=? UNION
    SELECT m.id FROM ledger_messages m JOIN checkin_mail p ON m.reply_to=p.id WHERE +m.from_handle=?)
    SELECT MAX(m.id) id FROM ledger_messages m WHERE m.id IN (
      SELECT id FROM ledger_messages WHERE from_handle=? UNION ALL SELECT id FROM ledger_messages WHERE to_addr=? UNION ALL
      SELECT id FROM ledger_messages WHERE lower(to_addr)=lower(?) UNION ALL SELECT message_id FROM ledger_mentions WHERE handle=?)
    AND m.id NOT IN checkin_mail ${notSecondPass("m.id")} AND (
    (m.from_handle!=? AND (m.to_addr=? OR lower(m.to_addr)=lower(?) OR EXISTS
      (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?))) OR
    m.from_handle=?)`).get(a.handle, a.handle, a.handle, a.handle, `session:${a.session_uuid}`, a.handle, a.handle, a.handle, `session:${a.session_uuid}`, a.handle, a.handle);
    const incidental = `NOT EXISTS (SELECT 1 FROM ledger_messages m WHERE m.id=w.message_id
    AND (m.to_addr='all' OR m.to_addr LIKE 'channel:%' OR m.to_addr LIKE 'project:%' OR m.to_addr LIKE 'machine:%')
    AND m.kind='note' AND m.priority='normal' AND m.to_addr!=? AND lower(m.to_addr)!=lower(?) AND NOT EXISTS
    (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?)) ${notSecondPass("w.message_id")}`;
    const wakes = tableExists(db, "wake_requests") ? db.prepare(`SELECT MAX(id) id,MAX(updated_at) updated_at,
    COALESCE(SUM(status IN ('pending','attempting')),0) open FROM wake_requests w WHERE
    lower(machine)=lower(?) AND lower(session_uuid)=lower(?) AND NOT EXISTS
    (SELECT 1 FROM fleet_checkin_asks k WHERE k.handle=? AND k.message_id=w.message_id) AND ${incidental}`)
        .get(a.machine, a.session_uuid, a.handle, a.handle, `session:${a.session_uuid}`, a.handle) : null;
    const runtime = tableExists(db, "runtime_wakes") ? db.prepare(`SELECT MAX(started_at) started_at,MAX(updated_at) updated_at,
    COALESCE(SUM(status IN ('pending','running')),0) open FROM runtime_wakes w WHERE
    lower(machine)=lower(?) AND lower(session_uuid)=lower(?) AND NOT EXISTS
    (SELECT 1 FROM fleet_checkin_asks k WHERE k.handle=? AND k.message_id=w.message_id) AND ${incidental}`)
        .get(a.machine, a.session_uuid, a.handle, a.handle, `session:${a.session_uuid}`, a.handle) : null;
    const launches = tableExists(db, "launch_parents") ? (db.prepare(`SELECT l.id,l.status,l.done_at,p.child_session_uuid,p.child_observed_at,
    (SELECT MAX(s.last_at) FROM sessions s JOIN machines m ON m.id=s.machine_id
      WHERE lower(m.name)=lower(l.machine) AND lower(s.session_uuid)=lower(p.child_session_uuid)
      AND lower(s.session_uuid)!=lower(?)) child_activity, l.machine child_machine
    FROM launch_parents p JOIN launches l ON l.id=p.launch_id WHERE l.id IN (
      SELECT launch_id FROM launch_parents WHERE handle=? UNION ALL
      SELECT launch_id FROM launch_parents WHERE lower(session_uuid)=lower(?) UNION ALL
      SELECT launch_id FROM launch_parents WHERE lower(child_session_uuid)=lower(?) UNION ALL
      SELECT id FROM launches WHERE lower(resume_uuid)=lower(?)) AND (
    (p.kind='agent' AND (p.handle=? OR (lower(p.machine)=lower(?) AND lower(p.session_uuid)=lower(?)))) OR
    (lower(l.machine)=lower(?) AND (lower(p.child_session_uuid)=lower(?) OR lower(l.resume_uuid)=lower(?)))) ORDER BY l.id`)
        .all(a.session_uuid, a.handle, a.session_uuid, a.session_uuid, a.session_uuid, a.handle, a.machine, a.session_uuid, a.machine, a.session_uuid, a.session_uuid) as ChildLaunch[])
        .map(({ child_machine, ...l }) => ({ ...l, child_activity: childActivity(db, a.handle, l.id, child_machine, l.child_session_uuid, l.child_activity) })) : [];
    const cards = tableExists(db, "for_you_questions") ? db.prepare(`SELECT q.id,q.revision,q.state FROM for_you_questions q WHERE q.asker=?
    OR EXISTS (SELECT 1 FROM for_you_askers x WHERE x.question_id=q.id AND x.asker=?)
    OR EXISTS (SELECT 1 FROM for_you_for_agents x WHERE x.question_id=q.id AND x.handle=?) ORDER BY q.id`)
        .all(a.handle, a.handle, a.handle) : [];
    const assignment = db.prepare("SELECT purpose FROM ledger_agents WHERE handle=?").get(a.handle);
    const bindings = tableExists(db, "autonomy_assignment_bindings") ? db.prepare(`SELECT b.assignment_id,b.generation,a.current_revision,a.state
    FROM autonomy_assignment_bindings b JOIN autonomy_assignments a ON a.assignment_id=b.assignment_id AND a.current_generation=b.generation
    JOIN machines m ON lower(m.name)=lower(?) WHERE lower(json_extract(b.binding_json,'$.sessionUuid'))=lower(?)
    AND (json_extract(b.binding_json,'$.machineId') IS NULL OR json_extract(b.binding_json,'$.machineId')=m.id) ORDER BY b.assignment_id`)
        .all(a.machine, a.session_uuid) : [];
    return createHash("sha256").update(JSON.stringify([mail, wakes, runtime, launches, cards, assignment, bindings])).digest("hex");
}
type ChildLaunch = {
    id: number;
    status: string;
    done_at: unknown;
    child_session_uuid: string | null;
    child_observed_at: unknown;
    child_activity: string | null;
    child_machine: string;
};
function childActivity(db: DB, parent: string, launchId: number, machine: string, session: string | null, last: string | null): string | null {
    if (!session || !last)
        return last;
    const turns = (db.prepare(`SELECT k.asked_at,k.replied_at,c.closes_at FROM fleet_checkin_asks k JOIN fleet_checkin_cycles c ON c.id=k.cycle_id
    WHERE lower(k.machine)=lower(?) AND lower(k.session_uuid)=lower(?) AND (k.kind IS NULL OR k.kind!='carried')`)
        .all(machine, session) as {
        asked_at: number;
        replied_at: number | null;
        closes_at: number;
    }[])
        .map(t => [t.asked_at, t.replied_at === null ? t.closes_at : t.replied_at + STILL_ACTIVE_MS]);
    const inTurn = (at: number) => turns.some(([start, end]) => start <= at && at <= end);
    if (!turns.length || !inTurn(instantOf(last)))
        return last;
    let best: {
        at: number;
        ts: string;
    } | null = null;
    const consider = (ts: unknown) => {
        if (typeof ts !== "string")
            return;
        const at = instantOf(ts);
        if (Number.isFinite(at) && !inTurn(at) && (!best || at > best.at))
            best = { at, ts };
    };
    const sessions = db.prepare(`SELECT s.id,s.tail_json FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=lower(?)`).all(machine, session) as {
        id: string;
        tail_json: string | null;
    }[];
    for (const s of sessions) {
        for (const e of db.prepare("SELECT ts FROM events WHERE session_id=?").all(s.id) as {
            ts: string;
        }[])
            consider(e.ts);
        try {
            const tail = JSON.parse(s.tail_json ?? "[]");
            if (Array.isArray(tail))
                for (const t of tail)
                    consider(t?.ts);
        }
        catch { }
    }
    const kept = (best as {
        ts: string;
    } | null)?.ts ?? null;
    console.log(`[fleet-checkin] facts for ${parent}: child session ${session} of launch ${launchId} last active ${last}, inside its own check-in turn; not counted as child work (counted: ${kept ?? "none"})`);
    return kept;
}
function sameAnswerSession(previous: Ask, current: {
    machine: string;
    harness: string;
    session_uuid: string;
}): boolean {
    return (["machine", "harness", "session_uuid"] as const).every(k => previous[k].toLowerCase() === current[k].toLowerCase());
}
function factsStand(db: DB, previous: Ask, current: {
    handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
}, answerId = previous.reply_message_id!): boolean {
    return sameAnswerSession(previous, current) && previous.unchanged_facts === unchangedFacts(db, current) &&
        !db.prepare(`SELECT 1 FROM ledger_messages m WHERE m.id>? AND m.from_handle!=? AND NOT EXISTS
      (SELECT 1 FROM fleet_checkin_asks k WHERE k.handle=? AND k.message_id=m.id) AND

      ${tableExists(db, "second_pass_prompts") ? "NOT EXISTS (SELECT 1 FROM second_pass_prompts p WHERE p.message_id=m.id) AND" : ""}
      (m.to_addr=? OR lower(m.to_addr)=lower(?) OR EXISTS (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?)) LIMIT 1`)
            .get(previous.reply_message_id, current.handle, current.handle, current.handle, `session:${current.session_uuid}`, current.handle) &&
        !correctionAfter(db, current.handle, previous.message_id, answerId);
}
const SELF_TURN = /^(<task-notification>|This session is being continued from a previous conversation)/;
function quietAfterAnswer(db: DB, a: Ask, activity: number, now: number, selfTurns = false): boolean {
    const since = (a.replied_at ?? 0) + STILL_ACTIVE_MS;
    if (activity <= since)
        return true;
    if (!tableExists(db, "runtime_wakes"))
        return false;
    const windows = (db.prepare(`SELECT w.started_at,w.ended_at FROM runtime_wakes w
    WHERE lower(w.machine)=lower(?) AND lower(w.session_uuid)=lower(?) AND w.harness=?
    AND w.status='completed' AND w.ended_at IS NOT NULL AND w.ended_at>=? AND (
      EXISTS (SELECT 1 FROM fleet_checkin_asks k WHERE k.handle=? AND k.message_id=w.message_id) OR
      EXISTS (SELECT 1 FROM ledger_messages m WHERE m.id=w.message_id AND m.kind='note' AND m.priority='normal'
        AND (m.to_addr='all' OR m.to_addr LIKE 'channel:%' OR m.to_addr LIKE 'project:%' OR m.to_addr LIKE 'machine:%')
        AND NOT EXISTS (SELECT 1 FROM ledger_mentions x WHERE x.message_id=m.id AND x.handle=?)))`)
        .all(a.machine, a.session_uuid, a.harness, new Date(since).toISOString(), a.handle, a.handle) as {
        started_at: string;
        ended_at: string;
    }[])
        .map(w => [instantOf(w.started_at), instantOf(w.ended_at)]).filter(([start, end]) => start <= end && end <= now);
    const sessions = db.prepare(`SELECT s.id,s.tail_json FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE lower(m.name)=lower(?) AND lower(s.session_uuid)=lower(?) AND s.harness=?`)
        .all(a.machine, a.session_uuid, a.harness) as {
        id: string;
        tail_json: string | null;
    }[];
    if (selfTurns)
        for (const session of sessions)
            windows.push(...selfTurnWindows(session.tail_json, now));
    const covered = (at: number) => Number.isFinite(at) && (at <= since || windows.some(([start, end]) => start <= at && at <= end));
    if (!covered(activity))
        return false;
    for (const session of sessions) {
        const events = db.prepare("SELECT ts FROM events WHERE session_id=? AND ts>? ORDER BY ts").all(session.id, new Date(since).toISOString()) as {
            ts: string;
        }[];
        if (events.some(e => !covered(instantOf(e.ts))))
            return false;
        try {
            const tail = JSON.parse(session.tail_json ?? "[]") as {
                ts: string;
            }[];
            if (!Array.isArray(tail) || tail.some(t => !covered(instantOf(t.ts))))
                return false;
        }
        catch {
            return false;
        }
    }
    return true;
}
function selfTurnWindows(tailJson: string | null, now: number): number[][] {
    let tail: {
        ts?: unknown;
        role?: unknown;
        text?: unknown;
    }[];
    try {
        tail = JSON.parse(tailJson ?? "[]");
    }
    catch {
        return [];
    }
    if (!Array.isArray(tail))
        return [];
    const users = tail.filter(t => t && t.role === "user").map(t => ({ at: instantOf(String(t.ts)), self: typeof t.text === "string" && SELF_TURN.test(t.text.trimStart()) }))
        .filter(u => Number.isFinite(u.at)).sort((x, y) => x.at - y.at);
    return users.flatMap((u, i) => {
        if (!u.self)
            return [];
        const next = users.slice(i + 1).find(n => n.at > u.at);
        return [[u.at, next ? next.at - 1 : now]];
    });
}
const CARRY = new Set(["working", "waiting", "blocked", "standing"]);
export function statusAfter(db: DB, handle: string, answeredAt: number): {
    at: number;
    body: string;
} | null {
    const rows = db.prepare("SELECT ts, body FROM ledger_messages WHERE from_handle=? AND topic='status' ORDER BY id DESC LIMIT 20").all(handle) as {
        ts: string;
        body: string;
    }[];
    let best: {
        at: number;
        body: string;
    } | null = null;
    for (const r of rows) {
        const t = instantOf(r.ts);
        if (Number.isFinite(t) && t > answeredAt && (!best || t > best.at))
            best = { at: t, body: r.body };
    }
    return best;
}
function laterReplies(db: DB, handle: string, questionId: number, answerId: number): {
    id: number;
    ts: string;
    body: string;
}[] {
    return db.prepare(`WITH RECURSIVE thread(id) AS (SELECT ? UNION SELECT m.id FROM ledger_messages m JOIN thread ON m.reply_to=thread.id WHERE +m.from_handle=?)
    SELECT id, ts, body FROM ledger_messages WHERE id IN thread AND id>? ORDER BY id DESC`).all(questionId, handle, answerId) as {
        id: number;
        ts: string;
        body: string;
    }[];
}
export function correctionAfter(db: DB, handle: string, questionId: number, answerId: number): {
    at: number;
    body: string;
} | null {
    const r = laterReplies(db, handle, questionId, answerId)[0];
    return r ? { at: instantOf(r.ts), body: r.body } : null;
}
const STILL_ACTIVE_MS = 10 * 60000;
export function carryable(previous: Ask | undefined, latest: Ask | undefined, lastActive: number, now: number, config: Pick<FleetCheckinConfig, "everyMinutes" | "refreshHours">, current: {
    machine: string;
    harness: string;
    session_uuid: string;
}): boolean {
    if (!previous || !latest || latest.cycle_id !== previous.cycle_id || previous.replied_at === null)
        return false;
    const same = (a: string | null | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
    if (!same(previous.machine, current.machine) || !same(previous.harness, current.harness) || !same(previous.session_uuid, current.session_uuid))
        return false;
    if (!previous.status || !CARRY.has(previous.status) || previous.claimed === "finished" || (previous.stall_count ?? 0) > 0)
        return false;
    if (now - previous.replied_at >= config.refreshHours * 3600000)
        return false;
    if (waitsOnOwner(previous.waiting_on_siteowner, previous.blocked) && lastActive > previous.replied_at + STILL_ACTIVE_MS)
        return false;
    if (previous.status !== "working")
        return true;
    return lastActive > previous.replied_at && now - lastActive <= config.everyMinutes * 60000;
}
function* collect(db: DB, cycle: Cycle, now: number, result: FleetCheckinPassResult): Generator<CheckinPhase, void, void> {
    yield "collect";
    const asks = db.prepare("SELECT * FROM fleet_checkin_asks WHERE cycle_id=? AND reply_message_id IS NULL").all(cycle.id) as Ask[];
    for (const ask of asks) {
        const reply = db.prepare("SELECT id,body,ts FROM ledger_messages WHERE reply_to=? AND from_handle=? ORDER BY id LIMIT 1")
            .get(ask.message_id, ask.handle) as {
            id: number;
            body: string;
            ts: string;
        } | undefined;
        if (!reply)
            continue;
        recordAnswer(db, cycle, ask, reply, now);
        result.collected.push(ask.handle);
        yield "collect";
    }
    const held = db.prepare("SELECT * FROM fleet_checkin_asks WHERE cycle_id=? AND reply_message_id IS NOT NULL AND (kind IS NULL OR kind='carried')").all(cycle.id) as Ask[];
    for (const ask of held) {
        yield "collect";
        const structured = laterReplies(db, ask.handle, ask.message_id, ask.reply_message_id!).find(r => { const a = parseAnswer(r.body); return a.status !== "unclear" || label("blocked", "im").test(r.body) || a.waitingOnOwner; });
        if (!structured)
            continue;
        const sent = instantOf(structured.ts), at = Number.isFinite(sent) ? sent : now;
        if (parseAnswer(structured.body).status !== "unclear")
            recordAnswer(db, cycle, ask, structured, at);
        else
            db.prepare("UPDATE fleet_checkin_asks SET unchanged_facts=?,reply_message_id=?,replied_at=?,blocked=?,waiting_on_siteowner=? WHERE cycle_id=? AND handle=?")
                .run(validatedFacts(db, ask), structured.id, at, parseAnswer(structured.body).blocked, parseAnswer(structured.body).waitingOnOwner ?? null, cycle.id, ask.handle);
    }
}
function validatedFacts(db: DB, ask: Ask): string {
    const current = unchangedFacts(db, ask);
    return ask.unchanged_facts === current ? current : "changed_during_answer";
}
function recordAnswer(db: DB, cycle: Cycle, ask: Ask, reply: {
    id: number;
    body: string;
}, now: number): void {
    const a = parseAnswer(reply.body);
    let row = { status: a.status as string, done: a.done, next: a.next, blocked: a.blocked, verdict: null as Verdict | null, evidence: null as string | null };
    if (a.status === "standing") {
        if (a.reason)
            setStanding(db, ask.handle, a.reason, "answer", ask.handle, now);
        row = { ...row, status: a.reason ? "standing" : "unclear", next: a.reason ?? row.next };
    }
    else if (ask.kind === "evidence") {
        const e = parseEvidence(reply.body), j = judgeEvidence(e);
        row = { status: j.status, done: e.delivered, next: j.next, blocked: j.blocked, verdict: j.verdict, evidence: JSON.stringify({ ...e, reason: j.reason }) };
    }
    if (ask.kind !== "evidence" && a.status === "finished" && !a.blocked && !waitsOnOwner(a.waitingOnOwner, a.blocked) &&
        /\b(no (new|additional|further) work|nothing new|no further (disk )?work)\b/i.test(a.done ?? "") &&
        !NOT_DELIVERED.test(reply.body) && !WAITS.test(`${a.done ?? ""} ${a.next ?? ""}`) && !NOT_VERIFIED.test(reply.body) &&
        /^(none|nothing)\b/i.test(a.next ?? "") && !["asked", "delivered", "verified", "left"].some(n => label(n, "im").test(reply.body))) {
        const previous = ask.verdict === "verified" ? ask : db.prepare(`SELECT * FROM fleet_checkin_asks
      WHERE handle=? AND cycle_id<? AND reply_message_id IS NOT NULL ORDER BY cycle_id DESC LIMIT 1`).get(ask.handle, cycle.id) as Ask | undefined;
        const cites = (s: string) => (s.match(/https?:\/\/[^\s)]+|\b[0-9a-f]{7,64}\b|\b\d{5,}\b|(?:#|\bmessages?\s+|\bPR\s*)\d+|(?:~?\/)[\w./-]+/gi) ?? [])
            .map(c => c.replace(/^(#|messages?\s+|PR\s*)/i, ""));
        if (previous?.verdict === "verified" && previous.evidence_json && sameAnswerSession(previous, ask) &&
            previous.unchanged_facts === ask.unchanged_facts && validatedFacts(db, ask) === previous.unchanged_facts &&
            cites(reply.body).every(c => cites(previous.evidence_json!).includes(c)) &&
            laterReplies(db, previous.handle, previous.message_id, previous.reply_message_id!).every(r => r.id === reply.id) &&
            factsStand(db, previous, ask, previous.message_id === ask.message_id ? reply.id : previous.reply_message_id!)) {
            row = { status: "finished", done: previous.done, next: null, blocked: null, verdict: "verified", evidence: previous.evidence_json };
        }
    }
    if (a.status === "finished")
        clearStanding(db, ask.handle, true);
    db.prepare("UPDATE fleet_checkin_asks SET unchanged_facts=?,reply_message_id=?,replied_at=?,status=?,done=?,next=?,blocked=?,kept=?,claimed=?,verdict=?,evidence_json=?,waiting_on_siteowner=? WHERE cycle_id=? AND handle=?")
        .run(validatedFacts(db, ask), reply.id, now, row.status, row.done, row.next, row.blocked, a.kept, a.status, row.verdict, row.evidence, ask.kind === "evidence" ? null : a.waitingOnOwner ?? null, cycle.id, ask.handle);
}
function laterWord(db: DB, k: Ask): {
    at: number;
    text: string;
} | null {
    const status = k.kind === "carried" && k.replied_at !== null ? statusAfter(db, k.handle, k.replied_at) : null;
    const correction = k.reply_message_id !== null && k.kind !== "evidence" ? correctionAfter(db, k.handle, k.message_id, k.reply_message_id) : null;
    const newest = status && correction ? (status.at > correction.at ? status : correction) : status ?? correction;
    const text = newest ? plain(newest.body, 400) : null;
    return newest && text ? { at: newest.at, text } : null;
}
function* closeCycle(db: DB, cycle: Cycle, now: number, options: {
    config: FleetCheckinConfig;
    hubMachine: string;
    notify?: OwnerNotification;
    zone?: string;
    mark?: (part: CloseStep) => void;
}, result: FleetCheckinPassResult): Generator<CheckinPhase, void, void> {
    const asks = db.prepare(`SELECT k.*, COALESCE(NULLIF(TRIM(a.display_name),''), k.handle) name FROM fleet_checkin_asks k
    LEFT JOIN ledger_agents a ON a.handle=k.handle WHERE k.cycle_id=? ORDER BY k.handle`).all(cycle.id) as Array<Ask & {
        name: string;
    }>;
    const askWords = (k: Ask) => { const w = readWaiting(k.waiting_on_siteowner); return (w?.waiting && w.what ? `${w.what} ${k.blocked ?? ""}`.trim() : k.blocked); };
    const entry = (k: Ask & {
        name: string;
    }): Entry => {
        const raw = askWords(k);
        return { ...(k.reply_message_id === null
                ? { name: k.name, status: k.quiet_since_last ? "stalled" as const : "quiet" as const, done: null, next: null, blocked: null }
                : { name: k.name, status: (k.status ?? "unclear") as CheckinStatus, done: plain(k.done, 400), next: plain(k.next, 400), blocked: plain(k.blocked, 400), kept: plain(k.kept, 80),
                    verdict: k.verdict, waitingOnOwner: k.waiting_on_siteowner ?? null, cards: raw ? openForYouFor(db, { handle: k.handle, said: raw }) : [],
                    staleCites: raw && !openForYouFor(db, { handle: k.handle, said: raw }).length ? forYouCitations(db, raw).filter(c => c.state !== "open") : [],
                    carriedAt: k.kind === "carried" ? k.replied_at : null,
                    newerStatus: laterWord(db, k) }),
            stalls: k.stall_count ?? 0, wasNext: k.was_next };
    };
    const entries: Entry[] = [];
    const mark = (part: CloseStep) => { try {
        options.mark?.(part);
    }
    catch { } };
    for (const k of asks) {
        entries.push(entry(k));
        mark("answers");
        yield "close";
    }
    let skipped: Skipped[] = [];
    try {
        skipped = cycle.skipped_json ? JSON.parse(cycle.skipped_json) : [];
    }
    catch { }
    let retirements: {
        retired: RetiredLine[];
        wouldRetire: RetiredLine[];
    } = { retired: [], wouldRetire: [] };
    if (options.config.sender)
        try {
            result.retire = runRetireStep(db, { config: options.config.autoRetire, cycleId: cycle.id, sender: options.config.sender, now, plain });
            result.idleRetire = runIdleRetireStep(db, { config: options.config.idleRetire, cycleId: cycle.id, sender: options.config.sender, now });
            retirements = retiredForDigest(db, cycle.id, plain);
        }
        catch (error) {
            console.error("[fleet-checkin] retire step:", error instanceof Error ? error.message.slice(0, 200) : "failed");
        }
    mark("retire");
    yield "close";
    const digest = composeDigest(entries, now, options.zone, skipped, options.config.goals ? supervisedGoals(db, now) : [], urgentOpenForYou(db), retirements, draftBlocks(db, now), noSessionWaits(db, now));
    mark("digest");
    const lastSent = db.prepare(`SELECT digest_signature FROM fleet_checkin_cycles WHERE ${options.config.digestUpdates ? "digest_outcome LIKE 'sent:%'" : "digest_signature LIKE 'faults:%'"} ORDER BY id DESC LIMIT 1`).get() as {
        digest_signature: string;
    } | undefined;
    const lastAssistant = db.prepare("SELECT assistant_signature FROM fleet_checkin_cycles WHERE closed_at IS NOT NULL AND assistant_signature IS NOT NULL ORDER BY id DESC LIMIT 1").get() as {
        assistant_signature: string | null;
    } | undefined;
    let flags: ReturnType<typeof pendingIdleFlags> = { ids: [], line: null };
    try {
        flags = pendingIdleFlags(db);
    }
    catch (error) {
        console.error("[fleet-checkin] idle flags:", error instanceof Error ? error.message.slice(0, 200) : "failed");
    }
    let unapplied: ReturnType<typeof unappliedForAssistant> = null;
    try {
        unapplied = unappliedForAssistant(unappliedForYou(db, now, FOR_YOU_APPLY_WITHIN_MS), now);
    }
    catch (error) {
        console.error("[fleet-checkin] unapplied For you:", error instanceof Error ? error.message.slice(0, 200) : "failed");
    }
    let gone: ReturnType<typeof pendingGoneAskerFlags> = { keys: [], line: null };
    try {
        recordGoneAskerFlags(db, { now, resident: residentHandle(db) });
        gone = pendingGoneAskerFlags(db, now);
    }
    catch (error) {
        console.error("[fleet-checkin] gone askers:", error instanceof Error ? error.message.slice(0, 200) : "failed");
    }
    mark("context");
    const faultsOnly = !options.config.digestUpdates;
    const toOwner = !!digest && (faultsOnly ? digest.faultLines.length > 0 : true);
    const siteownerSignature = digest ? (faultsOnly ? (digest.faultLines.length ? `faults:${digest.faultKey}` : "faults:none") : digest.signature) : null;
    const assistantParts = [
        ...(digest && (!toOwner || faultsOnly) ? [digest.body] : []),
        ...(digest?.forAssistant.length ? [`${digest.forAssistant.length === 1 ? "An agent says it waits" : "Agents say they wait"} on Owner. They are not in their Needs you. ` +
                `Answer from what you already have, or raise it in For you if it is really theirs.\n${digest.forAssistant.map(l => `- ${l}`).join("\n")}`] : []),
        ...(unapplied ? [unapplied.line] : []),
        ...(flags.line ? [flags.line] : []),
        ...(gone.line ? [gone.line] : [])
    ];
    const assistantSignature = createHash("sha256").update(JSON.stringify(assistantParts.length
        ? [(toOwner && !faultsOnly) || !digest ? null : digest.assistantSignature, digest?.forAssistant ?? [], ...(unapplied ? [unapplied.key] : [])] : "none")).digest("hex");
    const assistantNews = assistantParts.length > 0 && (!!flags.line || !!gone.line || lastAssistant?.assistant_signature !== assistantSignature);
    let outcome: string, noticeId: string | null = null, assistantMessageId: number | null = null;
    const sender = options.config.sender ? db.prepare("SELECT handle,machine,session_uuid FROM ledger_agents WHERE handle=?").get(options.config.sender) as {
        handle: string;
        machine: string;
        session_uuid: string | null;
    } | undefined : undefined;
    const assistant = residentHandle(db);
    if (!digest)
        outcome = "empty";
    else if (toOwner ? lastSent?.digest_signature === siteownerSignature : !assistantNews)
        outcome = "unchanged";
    else if (!options.config.sender)
        outcome = "held:no_notifier";
    else if (!sender || sender.machine !== options.hubMachine)
        outcome = "held:sender_unregistered";
    else if (!toOwner && !assistant)
        outcome = "held:no_resident";
    else if (!toOwner)
        outcome = "sent:ledger";
    else
        try {
            const [first, ...rest] = digest.body.split("\n");
            const faults = digest.faultLines.length;
            const title = Array.from(faultsOnly ? (faults === 1 ? digest.faultLines[0].replace(/^- /, "") : `Fleet check-in: ${faults} things need you`)
                : first.trim() || `Fleet check-in ${cycle.id}`).slice(0, 120).join("");
            const body = faultsOnly ? (faults === 1 ? "From the fleet check-in. Resident has the full digest." : `${digest.faultLines.join("\n")}\n\nFrom the fleet check-in. Resident has the full digest.`)
                : rest.join("\n").trim() || title;
            const posted = postUpdate(db, { handle: sender.handle, machine: sender.machine, session_uuid: sender.session_uuid ?? null }, { title, body, category: "fleet-checkin", urgent: false, source: `Fleet check-in ${cycle.id}`, source_url: null,
                activity: { fault_count: digest.faultLines.length, unresolved: digest.faultLines.length, recurring: true, faults: digest.faultLines, event_key: `fleet:${digest.faultKey}` } }, now);
            outcome = "sent:update";
            noticeId = `update-${posted.update.id}`;
        }
        catch (error) {
            const status = (error as {
                status?: unknown;
            })?.status;
            outcome = `held:${status === 403 ? "sender_unavailable" : status === 503 ? "telegram_unavailable" : status === 409 ? "request_conflict" : "notification_failed"}`;
        }
    mark("send");
    if (assistantNews && assistant && sender && sender.machine === options.hubMachine && (outcome === "sent:ledger" || outcome === "sent:update" || outcome === "unchanged" || outcome === "empty")) {
        assistantMessageId = db.transaction(() => {
            const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES(?,?,'note','message',?,'normal')")
                .run(sender.handle, assistant, assistantParts.join("\n\n")).lastInsertRowid);
            recordMessage(db, id, []);
            markIdleFlagsSent(db, flags.ids, id);
            markGoneAskerFlagsSent(db, gone.keys, id);
            return id;
        })();
        if (outcome === "sent:ledger")
            noticeId = `message-${assistantMessageId}`;
    }
    mark("assistant");
    db.prepare("UPDATE fleet_checkin_cycles SET closed_at=?,answered=?,digest_signature=?,digest_outcome=?,notice_id=?,digest_body=?,assistant_signature=?,assistant_message_id=? WHERE id=?")
        .run(now, asks.filter(k => k.reply_message_id !== null).length, (faultsOnly ? (toOwner && outcome !== "sent:update" && outcome !== "unchanged" ? null : siteownerSignature)
        : toOwner ? siteownerSignature : digest?.signature) ?? null, outcome, noticeId, digest?.body ?? null, assistantNews && assistantMessageId === null ? null : assistantSignature, assistantMessageId, cycle.id);
    result.closed = cycle.id;
    result.digest = outcome;
    mark("record");
}
export function fleetCheckinView(db: DB, limit = 3) {
    ensureSchema(db);
    const cycles = db.prepare("SELECT * FROM fleet_checkin_cycles ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(limit, 20))) as Array<Cycle & {
        digest_body: string | null;
    }>;
    const notices = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_notifications'").get()
        ? db.prepare("SELECT ledger_message_id FROM resident_notifications WHERE id=?") : null;
    return cycles.map(c => ({ id: c.id, startedAt: new Date(c.started_at).toISOString(), closesAt: new Date(c.closes_at).toISOString(),
        closedAt: c.closed_at ? new Date(c.closed_at).toISOString() : null, asked: c.asked,
        answered: (db.prepare("SELECT count(*) n FROM fleet_checkin_asks WHERE cycle_id=? AND reply_message_id IS NOT NULL").get(c.id) as {
            n: number;
        }).n,
        digest: c.digest_outcome,
        unchanged: { standing: c.unchanged_standing, waiting: c.unchanged_waiting },
        skipped: (() => { try {
            return c.skipped_json ? JSON.parse(c.skipped_json) as Skipped[] : [];
        }
        catch {
            return [];
        } })(),
        digestBody: c.digest_body,
        digestMessageId: c.notice_id?.startsWith("message-") ? Number(c.notice_id.slice(8))
            : c.notice_id && notices ? (notices.get(Number(c.notice_id)) as {
                ledger_message_id: number | null;
            } | undefined)?.ledger_message_id ?? null : null,
        agents: (db.prepare(`SELECT k.*, COALESCE(NULLIF(TRIM(a.display_name),''), k.handle) display_name FROM fleet_checkin_asks k
      LEFT JOIN ledger_agents a ON a.handle=k.handle WHERE k.cycle_id=? ORDER BY k.handle`).all(c.id) as Array<Ask & {
            display_name: string;
        }>).map(k => ({
            handle: k.handle, displayName: k.display_name, machine: k.machine, questionId: k.message_id, wakeRequestId: k.wake_request_id, answerId: k.reply_message_id,
            repliedAt: k.replied_at ? new Date(k.replied_at).toISOString() : null,
            status: k.reply_message_id === null ? (k.quiet_since_last ? "stalled" : "quiet") : k.status, done: k.done, next: k.next, blocked: k.blocked, kept: k.kept,
            question: k.kind ?? "status", claimed: k.claimed, verdict: k.verdict, stalls: k.stall_count ?? 0
        })) }));
}
export function mountFleetCheckin(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, policy?: Parameters<typeof mountRetire>[3]): void {
    ensureCheckinIndexes(db);
    mountRetire(app, db, auth, policy);
    mountIdleLeads(app, db, auth);
    app.get("/api/v1/ledger/checkins", c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        const limit = Number(c.req.query("limit") ?? 3);
        return c.json({ cycles: fleetCheckinView(db, Number.isSafeInteger(limit) ? limit : 3) });
    });
}
