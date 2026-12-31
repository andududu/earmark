import { noticeClaudeArtifactLink } from "./artifact-watch.js";
import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { browserCsrf, ownerBrowserSession, verifiedBrowserOrigin } from "./browser-security.js";
import type { ResidentNotificationInput } from "./resident-notifications.js";
import { holdForTelegram } from "./telegram-escalation.js";
import { admitUrgentTelegram, URGENT_CAP_REASON, URGENT_CAP_SUFFIX } from "./urgent-telegram-budget.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type TrustedInternalActor } from "./trusted-internal-actor.js";
type Row = Record<string, any>;
const BASE = "/api/v1/ledger/for-you/updates";
const HOUR_MS = 3600000, DAY_MS = 86400000;
export const UPDATE_LIMITS = { perHour: 20 } as const;
export const UPDATE_ARCHIVE_MS = { seen: 7 * DAY_MS, unseen: 14 * DAY_MS } as const;
export const UPDATE_STATES = ["unseen", "seen", "archived"] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];
const MAX = { title: 120, body: 6000, category: 32, source: 200, telegram: 3500 } as const;
const CATEGORY = /^[a-z0-9][a-z0-9-]{0,31}$/;
const URGENT_SENDERS = (resident: string | null) => new Set([resident, "resident-health-guard"].filter((h): h is string => !!h));
export function ensureForYouUpdatesSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS for_you_updates (
    id INTEGER PRIMARY KEY,
    sender TEXT NOT NULL, machine TEXT NOT NULL, session_uuid TEXT,
    title TEXT NOT NULL, body TEXT NOT NULL, category TEXT NOT NULL,
    source TEXT, source_url TEXT,
    urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0,1)),
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'unseen' CHECK (state IN ('unseen','seen','archived')),
    created_at INTEGER NOT NULL, seen_at INTEGER, archived_at INTEGER,
    telegram_notice_id TEXT,
    routine INTEGER NOT NULL DEFAULT 0, activity_json TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_for_you_updates_dedupe ON for_you_updates(sender, fingerprint) WHERE state<>'archived';
  CREATE INDEX IF NOT EXISTS idx_for_you_updates_state ON for_you_updates(state, id);
  CREATE INDEX IF NOT EXISTS idx_for_you_updates_sender ON for_you_updates(sender, created_at);`);
    try {
        db.exec("ALTER TABLE for_you_updates ADD COLUMN corrects INTEGER REFERENCES for_you_updates(id)");
    }
    catch { }
    try {
        db.exec("ALTER TABLE for_you_updates ADD COLUMN routine INTEGER NOT NULL DEFAULT 0");
    }
    catch { }
    try {
        db.exec("ALTER TABLE for_you_updates ADD COLUMN activity_json TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE for_you_updates ADD COLUMN actor_json TEXT");
    }
    catch { }
    try {
        db.exec("ALTER TABLE for_you_updates ADD COLUMN urgent_reason TEXT");
    }
    catch { }
    db.exec("CREATE INDEX IF NOT EXISTS idx_for_you_updates_corrects ON for_you_updates(corrects, id)");
}
export const CHECKIN_CATEGORY = "fleet-checkin";
const FOR_YOU_POINTER = /: urgent .+ question, For you #\d+ in Earmark$/;
export function checkinFaults(body: string): string[] {
    const lines = body.split("\n"), start = lines.findIndex(l => l.trim() === "Needs you");
    if (start < 0)
        return [];
    const end = lines.findIndex((l, i) => i > start && !l.startsWith("- "));
    return lines.slice(start + 1, end < 0 ? undefined : end).filter(l => !FOR_YOU_POINTER.test(l));
}
const CYCLE = /\b(?:check-?ins?|sweeps?|patrols?|health ?checks?|heartbeats?|hourly|half-hourly|(?:nightly|daily|\d+[- ]?min(?:ute)?s?) (?:cycle|check|pass|loop|run|sweep)s?|cycle #?\d+)\b/i;
const UNFIXED = /\b(?:could ?n[o'’]?t|can ?n[o'’]?t|cannot|unable to|failed to (?:fix|recover|restart|repair|resolve)|still (?:broken|failing|down|stuck|offline|blocked|erroring)|not (?:yet )?(?:fixed|resolved|recovered|repaired)|unresolved|unfixed|gave up|giving up|needs? (?:you|siteowner|a human|manual)|manual (?:fix|step|action)|waiting on siteowner)\b/i;
const NEGATED_BEFORE = /\b(?:no|zero|0|nothing|none)\s+(?:(?:is|was|are|were|that|which|i|we|left|remains?|remaining|faults?|issues?|problems?|errors?|failures?|incidents?)\s+){0,3}$/i;
const NEGATED_AFTER = /^\s*(?:faults?|issues?|problems?|items?)?\s*[:=–—-]\s*(?:none|nothing|no|n\/a|0)\b\W*$|^\s+(?:find|see|spot|detect)\s+(?:any|a single)\s+(?:faults?|problems?|issues?|errors?|failures?)\b/i;
export function reportsUnfixedFault(text: string): boolean {
    const unfixed = new RegExp(UNFIXED.source, "gi");
    return text.split(/(?<=[.;!?])\s+|\n+/).some(s => [...s.matchAll(unfixed)].some(m => !NEGATED_BEFORE.test(s.slice(0, m.index)) && !NEGATED_AFTER.test(s.slice(m.index! + m[0].length))));
}
export const isCheckinUpdate = (u: {
    category: string;
    title: string;
    source?: string | null;
}): boolean => u.category === CHECKIN_CATEGORY || CYCLE.test(u.title) || CYCLE.test(u.source ?? "");
export type UpdateActivity = {
    fault_count: number;
    unresolved: number;
    recurring: boolean;
    faults: string[];
    event_key: string | null;
};
export function parseUpdateActivity(value: unknown): UpdateActivity | null {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const v = value as Row;
    if (![v.fault_count, v.unresolved].every(n => Number.isSafeInteger(n) && n >= 0))
        return null;
    if (v.recurring !== undefined && typeof v.recurring !== "boolean")
        return null;
    const faults = v.faults ?? [];
    if (!Array.isArray(faults) || faults.length > 200 || !faults.every(line => typeof line === "string" && line.length <= 1000) || faults.join("\n").length > 40000)
        return null;
    if (faults.length && v.fault_count === 0 && v.unresolved === 0)
        return null;
    const event = v.event_key ?? null;
    if (event !== null && (typeof event !== "string" || !/^[a-z0-9._:-]{1,120}$/.test(event)))
        return null;
    return { fault_count: v.fault_count, unresolved: v.unresolved, recurring: v.recurring === true, faults, event_key: event };
}
const readActivity = (value: unknown) => { try {
    return typeof value === "string" ? parseUpdateActivity(JSON.parse(value)) : null;
}
catch {
    return null;
} };
export function isRoutineUpdate(u: {
    category: string;
    urgent?: boolean;
    activity?: unknown;
    title?: string;
    body?: string;
    source?: string | null;
}): boolean {
    const evidence = parseUpdateActivity(u.activity);
    return !u.urgent && !!evidence && (u.category === CHECKIN_CATEGORY || u.category === "assistant-health" || evidence.recurring)
        && evidence.fault_count === 0 && evidence.unresolved === 0;
}
const activityRow = (r: Row) => readActivity(r.corrected ? r.fix_activity : r.activity_json);
const routineRow = (r: Row) => !!(r.corrected ? r.fix_routine : r.routine) && isRoutineUpdate({ category: r.category, urgent: !!r.urgent, activity: activityRow(r) });
export const REPEAT_GAP_MS = 24 * HOUR_MS;
const REPEATING = new Set(["ops", "assistant-health"]);
const UNIT = String.raw `(?:%|\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|days?|weeks?|times?|attempts?|retries|tries|messages?|check-?ins?|cycles?|errors?|failures?|items?|[kmgt]i?b)\b)`;
const maskNumbers = (title: string) => title.toLowerCase().replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "#")
    .replace(new RegExp(String.raw `\b(?:\d+(?:[.,]\d+)*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(${UNIT})`, "g"), "#$1").replace(/\s+/g, " ").trim();
const stateTitle = (title: string) => maskNumbers(title)
    .replace(/\b(?:for|since|after|over|in)\s+(?:about\s+|over\s+|nearly\s+)?#\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|days?)\b/g, "")
    .replace(/\b(?:still|again|now)\b/g, "").replace(/\bhas been\b/g, "is").replace(/\bhave been\b/g, "are").replace(/[.!]+$/, "").replace(/\s+/g, " ").trim();
const restates = (a: string, b: string) => {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short === long || (short.split(" ").length >= 3 && long.startsWith(short + " "));
};
const faultSubject = (line: string) => line.slice(2).split(": ")[0].replace(/\s*\((?:status at|answer from) [^)]*\)$/, "");
function repeatKey(r: Row): string | null {
    if (r.corrected)
        return null;
    if (r.category === CHECKIN_CATEGORY) {
        const event = activityRow(r)?.event_key;
        return event ? `checkin|${r.sender}|${r.machine}|${event}` : null;
    }
    return REPEATING.has(r.category) ? `${r.sender}|${r.machine}|${r.category}|${r.source ?? ""}|${createHash("sha256").update(r.activity_json ?? "unknown").digest("hex").slice(0, 16)}` : null;
}
function groupRepeats(rows: Row[]): Row[][] {
    const open = new Map<string, Row[][]>(), groups: Row[][] = [];
    for (const r of rows) {
        const key = repeatKey(r), title = stateTitle(r.title), checkin = r.category === CHECKIN_CATEGORY;
        const group = key ? open.get(key)?.find(g => g[g.length - 1].created_at - r.created_at <= REPEAT_GAP_MS
            && (checkin || g.every(m => restates(stateTitle(m.title), title)))) : undefined;
        if (group) {
            group.push(r);
            continue;
        }
        const fresh = [r];
        groups.push(fresh);
        if (key)
            open.set(key, [...(open.get(key) ?? []), fresh]);
    }
    return groups;
}
export const updateFingerprint = (title: string, body: string): string => createHash("sha256").update(`${title.normalize("NFKC").trim()}\n${body.normalize("NFKC").trim()}`).digest("hex").slice(0, 32);
export function updatesRevision(db: DB): number {
    ensureForYouUpdatesSchema(db);
    return (db.prepare("SELECT COALESCE(MAX(id),0) + COUNT(seen_at) + COUNT(archived_at) k FROM for_you_updates").get() as Row).k;
}
export function archiveStaleUpdates(db: DB, now = Date.now()): number {
    return db.prepare(`UPDATE for_you_updates SET state='archived',archived_at=? WHERE state<>'archived' AND corrects IS NULL
    AND ((state='seen' AND seen_at<=?) OR (state='unseen' AND created_at<=?))`).run(now, now - UPDATE_ARCHIVE_MS.seen, now - UPDATE_ARCHIVE_MS.unseen).changes;
}
const SELECT = `SELECT u.*, a.display_name sender_name, EXISTS(SELECT 1 FROM for_you_updates c WHERE c.corrects=u.id) corrected,
  (SELECT c.title FROM for_you_updates c WHERE c.corrects=u.id ORDER BY c.id DESC LIMIT 1) fix_title,
  (SELECT c.body FROM for_you_updates c WHERE c.corrects=u.id ORDER BY c.id DESC LIMIT 1) fix_body,
  (SELECT c.created_at FROM for_you_updates c WHERE c.corrects=u.id ORDER BY c.id DESC LIMIT 1) fix_created_at,
  (SELECT c.routine FROM for_you_updates c WHERE c.corrects=u.id ORDER BY c.id DESC LIMIT 1) fix_routine,
  (SELECT c.activity_json FROM for_you_updates c WHERE c.corrects=u.id ORDER BY c.id DESC LIMIT 1) fix_activity FROM for_you_updates u LEFT JOIN ledger_agents a ON a.handle=u.sender`;
const LATEST_CORRECTION = `SELECT c.*, ca.display_name sender_name, (SELECT COUNT(*) FROM for_you_updates n WHERE n.corrects=c.corrects) corrections
  FROM for_you_updates c LEFT JOIN ledger_agents ca ON ca.handle=c.sender WHERE c.corrects=? ORDER BY c.id DESC LIMIT 1`;
const iso = (ms: number | null) => ms === null || ms === undefined ? null : new Date(ms).toISOString();
function correctionOf(db: DB | undefined, id: number) {
    const c = db?.prepare(LATEST_CORRECTION).get(id) as Row | undefined;
    return c ? { id: c.id as number, count: c.corrections as number, sender: { handle: c.sender as string, name: (c.sender_name || c.sender) as string },
        title: c.title as string, body: c.body as string, source: (c.source ?? null) as string | null, source_url: (c.source_url ?? null) as string | null,
        created_at: iso(c.created_at)! } : null;
}
export function publicUpdate(r: Row, db?: DB) {
    const activity = activityRow(r);
    return { id: r.id as number, sender: { handle: r.sender as string, name: (r.sender_name || r.sender) as string, machine: r.machine as string },
        title: r.title as string, body: r.body as string, category: r.category as string, urgent: Boolean(r.urgent),
        ...(r.urgent_reason ? { reason: r.urgent_reason as string } : {}),
        activity, routine: routineRow(r), ...(r.category === CHECKIN_CATEGORY && activity?.faults.length ? { fleet_faults: activity.faults } : {}),
        source: (r.source ?? null) as string | null, source_url: (r.source_url ?? null) as string | null,
        state: r.state as UpdateState, created_at: iso(r.created_at)!, seen_at: iso(r.seen_at), archived_at: iso(r.archived_at),
        correction: correctionOf(db, r.id as number) };
}
export type ForYouUpdate = ReturnType<typeof publicUpdate>;
const singleLine = (v: unknown, max: number): string | null => {
    if (typeof v !== "string")
        return null;
    const t = v.replace(/\s+/g, " ").trim();
    return t && Array.from(t).length <= max ? t : null;
};
export type UpdateInput = {
    title: string;
    body: string;
    category: string;
    urgent: boolean;
    source: string | null;
    source_url: string | null;
    activity?: UpdateActivity | null;
};
export function parseUpdateInput(b: Row): UpdateInput | string {
    const title = singleLine(b.title, MAX.title);
    if (!title)
        return `title: one line, 1–${MAX.title} characters.`;
    if (typeof b.body !== "string" || !b.body.trim() || Array.from(b.body).length > MAX.body)
        return `body: markdown, 1–${MAX.body} characters.`;
    const body = b.body.replace(/\r\n?/g, "\n").trim();
    const category = b.category === undefined || b.category === null || b.category === "" ? "other" : typeof b.category === "string" ? b.category.toLowerCase() : "";
    if (!CATEGORY.test(category))
        return `category: lowercase letters, digits and dashes, at most ${MAX.category} (e.g. email-digest, ops, finance, other).`;
    if (b.urgent !== undefined && typeof b.urgent !== "boolean")
        return "urgent must be true or false.";
    const source = b.source === undefined || b.source === null || b.source === "" ? null : singleLine(b.source, MAX.source);
    if (b.source && !source)
        return `source: one line, at most ${MAX.source} characters.`;
    let source_url: string | null = null;
    if (b.source_url !== undefined && b.source_url !== null && b.source_url !== "") {
        try {
            const u = new URL(String(b.source_url));
            if (!/^https?:$/.test(u.protocol) || String(b.source_url).length > 500)
                throw 0;
            source_url = u.toString();
        }
        catch {
            return "source_url: an http(s) link of at most 500 characters.";
        }
    }
    return { title, body, category, urgent: b.urgent === true, source, source_url, activity: parseUpdateActivity(b.activity) };
}
export class UpdateError extends Error {
    constructor(readonly status: 400 | 403 | 429, message: string) { super(message); }
}
export function postUpdate(db: DB, agent: {
    handle: string;
    machine: string;
    session_uuid: string | null;
}, input: UpdateInput, now = Date.now()) {
    ensureForYouUpdatesSchema(db);
    return db.transaction(() => {
        archiveStaleUpdates(db, now);
        const activity = parseUpdateActivity(input.activity);
        const routine = isRoutineUpdate({ ...input, activity });
        const fingerprint = activity || input.urgent
            ? createHash("sha256").update(JSON.stringify([input.title.normalize("NFKC").trim(), input.body.normalize("NFKC").trim(), input.category, activity, !!input.urgent])).digest("hex").slice(0, 32)
            : updateFingerprint(input.title, input.body);
        const same = db.prepare("SELECT id FROM for_you_updates WHERE sender=? AND fingerprint=? AND state<>'archived' AND corrects IS NULL").get(agent.handle, fingerprint) as Row | undefined;
        if (same)
            return { created: false, update: publicUpdate(db.prepare(`${SELECT} WHERE u.id=?`).get(same.id) as Row, db) };
        const recent = (db.prepare("SELECT COUNT(*) n FROM for_you_updates WHERE sender=? AND created_at>?").get(agent.handle, now - HOUR_MS) as Row).n;
        if (recent >= UPDATE_LIMITS.perHour)
            throw new UpdateError(429, `You posted ${recent} updates in the last hour. Batch them into one digest.`);
        const capped = input.urgent && !admitUrgentTelegram(db, agent.machine, agent.handle, now);
        const id = Number(db.prepare(`INSERT INTO for_you_updates(sender,machine,session_uuid,title,body,category,source,source_url,urgent,fingerprint,created_at,routine,activity_json,urgent_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(agent.handle, agent.machine, agent.session_uuid, input.title, input.body + (capped ? URGENT_CAP_SUFFIX : ""), input.category, input.source, input.source_url, input.urgent && !capped ? 1 : 0, fingerprint, now, routine ? 1 : 0, activity ? JSON.stringify(activity) : null, capped ? URGENT_CAP_REASON : null).lastInsertRowid);
        return { created: true, update: publicUpdate(db.prepare(`${SELECT} WHERE u.id=?`).get(id) as Row, db) };
    }).immediate();
}
export const MAX_CORRECTIONS = 5;
export function correctUpdate(db: DB, originalId: number, agent: {
    handle: string;
    machine: string;
    session_uuid: string | null;
}, b: Row, options: {
    resident: string | null;
    now?: number;
}) {
    ensureForYouUpdatesSchema(db);
    const now = options.now ?? Date.now();
    return db.transaction(() => {
        const target = db.prepare("SELECT * FROM for_you_updates WHERE id=?").get(originalId) as Row | undefined;
        if (!target)
            throw new UpdateError(400, "No such update.");
        const original = target.corrects ? db.prepare("SELECT * FROM for_you_updates WHERE id=?").get(target.corrects) as Row : target;
        if (agent.handle !== original.sender && agent.handle !== options.resident)
            throw new UpdateError(403, "Only the agent that sent this update, or Resident, can correct it.");
        if (b.urgent !== undefined && b.urgent !== false)
            throw new UpdateError(400, "A correction is never urgent: it sends no notification.");
        const input = parseUpdateInput({ ...b, title: b.title ?? original.title, category: original.category, urgent: false });
        if (typeof input === "string")
            throw new UpdateError(400, input);
        const latest = (db.prepare(LATEST_CORRECTION).get(original.id) as Row | undefined) ?? original;
        if (latest.title === input.title && latest.body === input.body && JSON.stringify(readActivity(latest.activity_json)) === JSON.stringify(input.activity))
            throw new UpdateError(400, "That is what the update already says.");
        const count = (db.prepare("SELECT COUNT(*) n FROM for_you_updates WHERE corrects=?").get(original.id) as Row).n;
        if (count >= MAX_CORRECTIONS)
            throw new UpdateError(429, `This update has been corrected ${count} times. Post a new update instead.`);
        const recent = (db.prepare("SELECT COUNT(*) n FROM for_you_updates WHERE sender=? AND created_at>?").get(agent.handle, now - HOUR_MS) as Row).n;
        if (recent >= UPDATE_LIMITS.perHour)
            throw new UpdateError(429, `You posted ${recent} updates in the last hour. Batch them into one digest.`);
        db.prepare(`INSERT INTO for_you_updates(sender,machine,session_uuid,title,body,category,source,source_url,urgent,fingerprint,state,created_at,seen_at,archived_at,corrects,routine,activity_json)
      VALUES (?,?,?,?,?,?,?,?,0,?,'archived',?,NULL,?,?,?,?)`).run(agent.handle, agent.machine, agent.session_uuid, input.title, input.body, original.category, input.source ?? original.source ?? null, input.source_url ?? original.source_url ?? null, updateFingerprint(input.title, input.body), now, now, original.id, isRoutineUpdate(input) ? 1 : 0, input.activity ? JSON.stringify(input.activity) : null);
        return publicUpdate(db.prepare(`${SELECT} WHERE u.id=?`).get(original.id) as Row, db);
    })();
}
export const WORKSTREAM_MS = 12 * HOUR_MS;
export const UPDATE_WARNING = "You already sent Owner an Update in this category in the last 12 hours. Updates are for finished results, one per workstream a day: send progress to Resident or your project channel, and fold the rest into one end-of-day result.";
export function sameWorkstreamRecently(db: DB, sender: string, category: string, exceptId: number, now = Date.now()): boolean {
    return !!db.prepare("SELECT 1 FROM for_you_updates WHERE sender=? AND category=? AND id<>? AND created_at>?").get(sender, category, exceptId, now - WORKSTREAM_MS);
}
export function listUpdates(db: DB, f: {
    states?: UpdateState[];
    category?: string | null;
    machine?: string | null;
    limit?: number;
} = {}, now = Date.now()) {
    ensureForYouUpdatesSchema(db);
    archiveStaleUpdates(db, now);
    const states = f.states?.length ? f.states : ["unseen", "seen"] as UpdateState[];
    const m = f.machine ?? null;
    return (db.prepare(`${SELECT} WHERE u.corrects IS NULL AND u.state IN (${states.map(() => "?").join(",")}) AND (? IS NULL OR u.category=?) AND (? IS NULL OR u.machine=?)
    ORDER BY u.id DESC LIMIT ?`).all(...states, f.category ?? null, f.category ?? null, m, m, Math.min(Math.max(f.limit ?? 100, 1), 300)) as Row[]).map(r => publicUpdate(r, db));
}
const liveRows = (db: DB, machine: string | null) => db.prepare(`${SELECT} WHERE u.corrects IS NULL AND u.state IN ('unseen','seen')
  AND (? IS NULL OR u.machine=?) ORDER BY u.created_at DESC,u.id DESC`).all(machine, machine) as Row[];
const liveLines = (db: DB, machine: string | null) => groupRepeats(liveRows(db, machine).filter(r => !routineRow(r)));
export const ROUTINE_SEEN_MS = DAY_MS;
export function expireRoutineUpdates(db: DB, now = Date.now()): number {
    ensureForYouUpdatesSchema(db);
    return db.transaction(() => {
        const rows = db.prepare(`${SELECT} WHERE u.corrects IS NULL AND u.state='unseen' AND u.created_at<=?`).all(now - ROUTINE_SEEN_MS) as Row[];
        const mark = db.prepare("UPDATE for_you_updates SET state='seen',seen_at=? WHERE id=? AND state='unseen'");
        return rows.filter(r => routineRow(r) && !r.urgent && Math.max(r.created_at, r.fix_created_at ?? 0) <= now - ROUTINE_SEEN_MS)
            .reduce((n, r) => n + mark.run(now, r.id).changes, 0);
    }).immediate();
}
function updateLine(group: Row[], db: DB) {
    const [latest, ...earlier] = group, line = publicUpdate(latest, db);
    if (!earlier.length)
        return line;
    return { ...line, urgent: group.some(r => r.urgent), state: (group.some(r => r.state === "unseen") ? "unseen" : line.state) as UpdateState,
        repeats: { count: group.length, earlier: earlier.map(r => ({ id: r.id as number, title: r.title as string, created_at: iso(r.created_at)! })) } };
}
function lineRows(db: DB, machine: string | null, history: boolean) {
    const rows = liveRows(db, machine).map(row => ({ row, routine: routineRow(row) }));
    if (history) {
        const archived = db.prepare(`${SELECT} WHERE u.corrects IS NULL AND u.state='archived'
      AND (? IS NULL OR u.machine=?) ORDER BY u.created_at DESC,u.id DESC`).all(machine, machine) as Row[];
        rows.push(...archived.map(row => ({ row, routine: true })));
        rows.sort((a, b) => b.row.created_at - a.row.created_at || b.row.id - a.row.id);
    }
    return rows;
}
export function listUpdateLines(db: DB, f: {
    machine?: string | null;
    limit?: number;
    states?: UpdateState[];
    offset?: number;
} = {}, now = Date.now()) {
    ensureForYouUpdatesSchema(db);
    archiveStaleUpdates(db, now);
    const machine = f.machine ?? null;
    const states = new Set(f.states?.length ? f.states : ["unseen", "seen"]);
    const history = states.has("archived"), limit = Math.min(Math.max(Math.trunc(f.limit ?? 100), 1), 300);
    const offset = Number.isSafeInteger(f.offset) && f.offset! >= 0 ? f.offset! : 0;
    const rows = lineRows(db, machine, history);
    const wanted = (g: Row[]) => states.has(g.some(r => r.state === "unseen") ? "unseen" : g[0].state);
    const significant = groupRepeats(rows.filter(r => !r.routine).map(r => r.row)).filter(wanted);
    const routineRows = rows.filter(r => r.routine).map(r => r.row);
    if (!history)
        return { updates: significant.slice(offset, offset + limit).map(g => updateLine(g, db)),
            routine: routineRows.filter(r => states.has(r.state)).slice(0, 50).map(r => publicUpdate(r, db)),
            next_offset: offset + limit < significant.length ? offset + limit : null };
    const groups = [...significant.map(group => ({ group, routine: false })),
        ...groupRepeats(routineRows).filter(wanted).map(group => ({ group, routine: true }))]
        .sort((a, b) => b.group[0].created_at - a.group[0].created_at || b.group[0].id - a.group[0].id);
    const page = groups.slice(offset, offset + limit);
    return { updates: page.filter(g => !g.routine).map(g => updateLine(g.group, db)),
        routine: page.filter(g => g.routine).map(g => updateLine(g.group, db)),
        next_offset: offset + limit < groups.length ? offset + limit : null };
}
export function unseenUpdateCount(db: DB, machine: string | null = null, now = Date.now()): number {
    ensureForYouUpdatesSchema(db);
    archiveStaleUpdates(db, now);
    return liveLines(db, machine).filter(g => g.some(r => r.state === "unseen")).length;
}
function markLineSeen(db: DB, id: number, now = Date.now()): void {
    const rows = lineRows(db, null, true), target = rows.find(r => r.row.id === id);
    const group = target ? groupRepeats(rows.filter(r => r.routine === target.routine).map(r => r.row)).find(g => g.some(r => r.id === id)) : undefined;
    db.transaction(() => { for (const r of group ?? [{ id }])
        markUpdatesSeen(db, { id: r.id }, now); })();
}
export function markUpdatesSeen(db: DB, sel: {
    id?: number;
    category?: string | null;
    createdBefore?: number | null;
}, now = Date.now()): number {
    ensureForYouUpdatesSchema(db);
    return db.prepare(`UPDATE for_you_updates SET state='seen',seen_at=? WHERE state='unseen' AND corrects IS NULL AND (? IS NULL OR id=?) AND (? IS NULL OR category=?)
    AND (? IS NULL OR (created_at<? AND NOT EXISTS(SELECT 1 FROM for_you_updates c WHERE c.corrects=for_you_updates.id AND c.created_at>=?)))`)
        .run(now, sel.id ?? null, sel.id ?? null, sel.category ?? null, sel.category ?? null, sel.createdBefore ?? null, sel.createdBefore ?? null, sel.createdBefore ?? null).changes;
}
const isObject = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
type Deps = {
    reader: (c: any) => {
        owner: boolean;
        machine: string | null;
    } | null;
    scope: (c: any) => {
        machine: string | null;
    } | null | "refused";
    ownerWrite: (c: any) => Response | null;
    principalCsrf: (c: any) => string | null;
    agentOnMachine: (machine: string, b: Row) => Row | string;
    isOwnDevice: (machine: string) => boolean;
    residentHandle: () => string | null;
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
    notify?: (input: ResidentNotificationInput) => unknown;
};
export function mountForYouUpdates(app: Hono, db: DB, deps: Deps): void {
    ensureForYouUpdatesSchema(db);
    const noStore = (c: any) => c.header("Cache-Control", "private, no-store");
    const guard = (c: any) => {
        const seen = deps.scope(c);
        if (!seen)
            return { fail: c.json({ error: "Authentication required." }, 401) };
        if (seen === "refused")
            return { fail: c.json({ error: "For you is only for Owner's own devices." }, 403) };
        return { seen };
    };
    app.get(BASE, c => {
        const g = guard(c);
        if ("fail" in g)
            return g.fail;
        noStore(c);
        const raw = c.req.query("state");
        const states = raw === "all" ? [...UPDATE_STATES] : raw ? raw.split(",").filter((s): s is UpdateState => (UPDATE_STATES as readonly string[]).includes(s)) : undefined;
        if (raw && !states?.length)
            return c.json({ error: `state: all or ${UPDATE_STATES.join(", ")}.` }, 400);
        const offset = Number(c.req.query("offset") ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0)
            return c.json({ error: "offset: a nonnegative integer." }, 400);
        if (c.req.query("view") === "lines")
            return c.json({ ...listUpdateLines(db, { machine: g.seen.machine, states, offset, limit: Number(c.req.query("limit")) || 100 }),
                unseen: unseenUpdateCount(db, g.seen.machine), csrf_token: deps.principalCsrf(c) });
        const category = c.req.query("category") || null;
        return c.json({ updates: listUpdates(db, { states, category, machine: g.seen.machine, limit: Number(c.req.query("limit")) || 100 }),
            unseen: unseenUpdateCount(db, g.seen.machine), csrf_token: deps.principalCsrf(c) });
    });
    app.get(`${BASE}/:id`, c => {
        const g = guard(c);
        if ("fail" in g)
            return g.fail;
        noStore(c);
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return c.json({ error: "No such update." }, 404);
        const row = db.prepare(`${SELECT} WHERE u.id=? AND u.corrects IS NULL AND (? IS NULL OR u.machine=?)`)
            .get(id, g.seen.machine, g.seen.machine) as Row | undefined;
        return row ? c.json({ update: publicUpdate(row, db) }) : c.json({ error: "No such update." }, 404);
    });
    app.post(BASE, async (c) => {
        const who = deps.reader(c);
        if (!who?.machine)
            return c.json({ error: "Agents post these with their machine token." }, who ? 403 : 401);
        if (!deps.isOwnDevice(who.machine))
            return c.json({ error: "For you is only for Owner's own devices." }, 403);
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (!isObject(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const agent = deps.agentOnMachine(who.machine, b);
        if (typeof agent === "string")
            return c.json({ error: agent }, 403);
        const input = parseUpdateInput(b);
        if (typeof input === "string")
            return c.json({ error: input }, 400);
        const authenticate = () => { const current = deps.reader(c); return { ok: !!current?.machine, machine: current?.machine ?? null }; };
        let actor: TrustedInternalActor | undefined;
        if (input.urgent && !URGENT_SENDERS(deps.residentHandle()).has(agent.handle)) {
            const qualified = resolveTrustedInternalActor(db, authenticate(), deps.ownDevices(), { from: b.from, session: b.session }, deps.systemSenders());
            if (!qualified.ok)
                return c.json({ error: "Urgent Updates require a qualified internal agent.", reason: qualified.reason }, 403);
            actor = qualified.actor;
        }
        try {
            const r = db.transaction(() => {
                if (actor) {
                    const current = recheckTrustedInternalActor(db, authenticate, deps.ownDevices, actor, deps.systemSenders);
                    if (!current.ok)
                        throw new UpdateError(403, `Internal actor no longer qualified: ${current.reason}.`);
                }
                const result = postUpdate(db, { handle: actor?.handle ?? agent.handle, machine: actor?.machine ?? who.machine!, session_uuid: actor?.session ?? agent.session_uuid ?? null }, input);
                if (actor && result.created)
                    db.prepare("UPDATE for_you_updates SET actor_json=? WHERE id=?").run(JSON.stringify(actor), result.update.id);
                return result;
            }).immediate();
            let telegram: {
                status: string;
                error?: string;
                due_at?: string;
            } | undefined;
            if (r.created && r.update.urgent) {
                const profile = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
                    ? db.prepare("SELECT telegram_enabled,telegram_chat_id FROM resident_profile WHERE id='resident'").get() as {
                        telegram_enabled: number;
                        telegram_chat_id: string | null;
                    } | undefined
                    : undefined;
                const name = (db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?").get(agent.handle) as Row | undefined)?.display_name?.trim() || agent.handle;
                const held = profile ? holdForTelegram(db, profile, r.update.id, `${name} (@${agent.handle}${actor ? `, via ${actor.machine}` : ""})\n\n${input.title}\n\n${input.body}`) : null;
                if (held)
                    db.prepare("UPDATE for_you_updates SET telegram_notice_id=? WHERE id=?").run(`escalation-${held.id}`, r.update.id);
                telegram = held ? { status: "held_until_unseen", due_at: new Date(held.due_at).toISOString() }
                    : { status: "skipped", error: "Telegram is not available on this hub." };
            }
            if (r.created) {
                try {
                    noticeClaudeArtifactLink(db, { from: actor?.handle ?? agent.handle, text: `${input.title}\n${input.body}\n${input.source ?? ""}\n${input.source_url ?? ""}`, where: `For you Update ${r.update.id}` });
                }
                catch (e) {
                    console.error(`earmark: artifact watch: For you Update ${r.update.id} not checked: ${(e as Error).message}`);
                }
            }
            const warning = r.created && sameWorkstreamRecently(db, agent.handle, input.category, r.update.id) ? UPDATE_WARNING : undefined;
            return c.json({ ok: true, deduped: !r.created, update: r.update, urgent: r.update.urgent,
                ...(r.update.reason ? { reason: r.update.reason } : {}), ...(telegram ? { telegram } : {}), ...(warning ? { warning } : {}) }, r.created ? 201 : 200);
        }
        catch (e) {
            if (e instanceof UpdateError)
                return c.json({ error: e.message }, e.status);
            throw e;
        }
    });
    app.post(`${BASE}/:id/correct`, async (c) => {
        const who = deps.reader(c);
        if (!who?.machine)
            return c.json({ error: "Agents correct their updates with their machine token." }, who ? 403 : 401);
        if (!deps.isOwnDevice(who.machine))
            return c.json({ error: "For you is only for Owner's own devices." }, 403);
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (!isObject(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const agent = deps.agentOnMachine(who.machine, b);
        if (typeof agent === "string")
            return c.json({ error: agent }, 403);
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return c.json({ error: "No such update." }, 404);
        try {
            const update = correctUpdate(db, id, { handle: agent.handle, machine: who.machine, session_uuid: agent.session_uuid ?? null }, b, { resident: deps.residentHandle() });
            return c.json({ ok: true, update }, 201);
        }
        catch (e) {
            if (e instanceof UpdateError)
                return c.json({ error: e.message }, e.message === "No such update." ? 404 : e.status);
            throw e;
        }
    });
    app.post(`${BASE}/seen`, async (c) => {
        noStore(c);
        const refused = deps.ownerWrite(c);
        if (refused)
            return refused;
        let b: Row = {};
        try {
            b = await c.req.json();
        }
        catch { }
        if (!isObject(b))
            b = {};
        const category = typeof b.category === "string" && CATEGORY.test(b.category) ? b.category : null;
        const marked = markUpdatesSeen(db, { category });
        return c.json({ ok: true, marked, unseen: unseenUpdateCount(db) });
    });
    app.post(`${BASE}/seen-older`, c => {
        noStore(c);
        const refused = deps.ownerWrite(c);
        if (refused)
            return refused;
        const now = Date.now();
        const marked = markUpdatesSeen(db, { createdBefore: now - DAY_MS }, now);
        return c.json({ ok: true, marked, unseen: unseenUpdateCount(db) });
    });
    app.post(`${BASE}/:id/seen`, c => {
        noStore(c);
        const refused = deps.ownerWrite(c);
        if (refused)
            return refused;
        const id = Number(c.req.param("id"));
        const row = Number.isSafeInteger(id) && id > 0 ? db.prepare(`${SELECT} WHERE u.id=? AND u.corrects IS NULL`).get(id) as Row | undefined : undefined;
        if (!row)
            return c.json({ error: "No such update." }, 404);
        markLineSeen(db, id);
        return c.json({ ok: true, update: publicUpdate(db.prepare(`${SELECT} WHERE u.id=?`).get(id) as Row, db), unseen: unseenUpdateCount(db) });
    });
}
