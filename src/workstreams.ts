import type { Hono } from "hono";
import type { DB } from "./db.js";
import { AGENTS_QUERY } from "./ledger.js";
import { agentPresence, runtimeRevision } from "./agent-presence.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
import { residentHandles } from "./owner-conversation.js";
import { agentOnMachine } from "./for-you.js";
import { currentParentFilter } from "./launch-parents.js";
export const WORKSTREAMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS workstreams (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  addresses_json TEXT NOT NULL DEFAULT '[]',
  wiki_path TEXT,
  summary TEXT,
  summary_by TEXT,
  summary_at TEXT,
  next_milestone TEXT,
  next_date TEXT,
  progress TEXT,
  lead TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workstreams_seeded (at TEXT NOT NULL);
`;
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const CHANNEL = /^channel:[a-z0-9][a-z0-9._-]{0,79}$/;
const PROJECT = /^project:(.{1,120})$/;
const DAY_MS = 86400000;
const ACTIVE_MS = 10 * 60000;
const NOW_MS = 30 * 60000;
const ACTIVE_CARD_MS = 2 * 3600000;
const PARKED_MS = 6 * 3600000;
const STANDING_MS = 36 * 3600000;
const CACHE_MS = 15000;
const SYSTEM_HANDLES = new Set(["human", "earmark", "fleet-checkin", "all"]);
export interface Workstream {
    slug: string;
    title: string;
    goal: string;
    addresses: string[];
    wiki_path: string | null;
    summary: string | null;
    summary_by: string | null;
    summary_at: string | null;
    next_milestone: string | null;
    next_date: string | null;
    progress: string | null;
    lead: string | null;
    position: number;
    archived: boolean;
    updated_by: string | null;
    created_at: string;
    updated_at: string;
}
const iso = (ms: number) => new Date(ms).toISOString();
const clip = (text: string, max: number) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat; };
export function canonicalAddress(db: DB, raw: unknown): string | null {
    if (typeof raw !== "string")
        return null;
    const value = raw.trim();
    if (CHANNEL.test(value))
        return value;
    const project = PROJECT.exec(value);
    if (!project)
        return null;
    const key = project[1];
    const row = (/^\d+$/.test(key) ? db.prepare("SELECT id FROM projects WHERE id=?").get(Number(key))
        : db.prepare("SELECT id FROM projects WHERE name=?").get(key)) as {
        id: number;
    } | undefined;
    return row ? `project:${row.id}` : null;
}
export function ensureWorkstreams(db: DB, now = Date.now()): void {
    db.exec(WORKSTREAMS_SCHEMA);
    const columns = new Set((db.prepare("PRAGMA table_info(workstreams)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const column of ["next_milestone", "next_date", "progress", "lead"])
        if (!columns.has(column))
            db.exec(`ALTER TABLE workstreams ADD COLUMN ${column} TEXT`);
    if (db.prepare("SELECT 1 FROM workstreams_seeded").get())
        return;
    db.prepare("INSERT INTO workstreams_seeded(at) VALUES(?)").run(iso(now));
}
const rowToWorkstream = (r: Record<string, any>): Workstream => {
    let addresses: string[] = [];
    try {
        const parsed = JSON.parse(r.addresses_json);
        if (Array.isArray(parsed))
            addresses = parsed.filter((a: unknown) => typeof a === "string");
    }
    catch { }
    return { slug: r.slug, title: r.title, goal: r.goal, addresses, wiki_path: r.wiki_path ?? null, summary: r.summary ?? null,
        summary_by: r.summary_by ?? null, summary_at: r.summary_at ?? null, next_milestone: r.next_milestone ?? null, next_date: r.next_date ?? null,
        progress: r.progress ?? null, lead: r.lead ?? null, position: r.position, archived: !!r.archived,
        updated_by: r.updated_by ?? null, created_at: r.created_at, updated_at: r.updated_at };
};
export function listWorkstreams(db: DB, includeArchived = true): Workstream[] {
    ensureWorkstreams(db);
    return (db.prepare(`SELECT * FROM workstreams ${includeArchived ? "" : "WHERE archived=0"} ORDER BY position, slug`).all() as Record<string, any>[]).map(rowToWorkstream);
}
const NOT_FOR_SITE_OWNER: [
    RegExp,
    string
][] = [
    [/(^|\s)@[a-z0-9]/i, "agent handles"],
    [/#\d/, "message numbers"],
    [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i, "commit hashes"],
    [/\b[a-z]+\d{3,}\b/i, "ticket or message IDs"],
    [/[\w.-]+\/[\w./-]*\.\w+/, "file paths"],
];
function plainEnglish(key: string, value: string | null | undefined): void {
    if (!value)
        return;
    for (const [pattern, what] of NOT_FOR_SITE_OWNER)
        if (pattern.test(value))
            throw new Error(`${key}: write this for Owner in plain English, without ${what}.`);
}
const calendarDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
export function saveWorkstream(db: DB, slug: string, body: any, by: string, now = Date.now()): {
    ok: true;
    workstream: Workstream;
    created: boolean;
} | {
    ok: false;
    error: string;
} {
    ensureWorkstreams(db);
    if (!SLUG.test(slug))
        return { ok: false, error: "slug: lower-case letters, digits and dashes, up to 48." };
    if (!body || typeof body !== "object" || Array.isArray(body))
        return { ok: false, error: "Send a JSON object." };
    const existing = db.prepare("SELECT * FROM workstreams WHERE slug=?").get(slug) as Record<string, any> | undefined;
    const next: Record<string, any> = existing ? { ...existing } : { slug, goal: "", addresses_json: "[]", position: 100, archived: 0, created_at: iso(now) };
    const text = (key: string, max: number, required = false): string | null | undefined => {
        if (!(key in body))
            return undefined;
        const v = body[key];
        if (v === null && !required)
            return null;
        if (typeof v !== "string" || (required && !v.trim()) || v.trim().length > max)
            throw new Error(`${key}: ${required ? "required, " : ""}text up to ${max} characters.`);
        return v.trim();
    };
    try {
        const title = text("title", 80, true);
        if (title !== undefined)
            next.title = title;
        const goal = text("goal", 200);
        if (goal !== undefined)
            next.goal = goal ?? "";
        const wiki = text("wiki_path", 300);
        if (wiki !== undefined)
            next.wiki_path = wiki || null;
        const summary = text("summary", 240);
        plainEnglish("summary", summary);
        if (summary !== undefined) {
            next.summary = summary || null;
            next.summary_by = summary ? by : null;
            next.summary_at = summary ? iso(now) : null;
        }
        const milestone = text("next_milestone", 120);
        plainEnglish("next_milestone", milestone);
        if (milestone !== undefined)
            next.next_milestone = milestone || null;
        if ("next_date" in body) {
            const day = body.next_date;
            if (day !== null && (typeof day !== "string" || !calendarDay(day)))
                throw new Error("next_date: YYYY-MM-DD, the latest it is likely to land (the panel says \"by 15 Nov\"), or null.");
            next.next_date = day;
        }
        const progress = text("progress", 60);
        plainEnglish("progress", progress);
        if (progress && /\d\s*%/.test(progress))
            throw new Error("progress: count something real (\"3 of 5 parts printed\"), not a percentage.");
        if (progress !== undefined)
            next.progress = progress || null;
        if ("lead" in body) {
            const lead = body.lead === null ? null : typeof body.lead === "string" ? body.lead.trim().toLowerCase() : "";
            if (lead !== null && !db.prepare("SELECT 1 FROM ledger_agents WHERE handle=?").get(lead))
                throw new Error("lead: a registered agent's handle, or null.");
            next.lead = lead;
        }
        if ("addresses" in body) {
            if (!Array.isArray(body.addresses) || body.addresses.length > 20)
                throw new Error("addresses: a list of up to 20 channel:<slug> or project:<name|id> addresses.");
            const resolved: string[] = [];
            for (const raw of body.addresses) {
                const address = canonicalAddress(db, raw);
                if (!address)
                    throw new Error(`addresses: ${JSON.stringify(raw)} is not a channel:<slug> or a known project:<name|id>.`);
                if (!resolved.includes(address))
                    resolved.push(address);
            }
            next.addresses_json = JSON.stringify(resolved);
        }
        if ("position" in body) {
            if (!Number.isSafeInteger(body.position) || body.position < 0 || body.position > 1000)
                throw new Error("position: an integer 0-1000.");
            next.position = body.position;
        }
        if ("archived" in body) {
            if (typeof body.archived !== "boolean")
                throw new Error("archived: true or false.");
            next.archived = body.archived ? 1 : 0;
        }
    }
    catch (e) {
        return { ok: false, error: (e as Error).message };
    }
    if (!next.title)
        return { ok: false, error: "title: required for a new workstream." };
    next.updated_by = by;
    next.updated_at = iso(now);
    db.prepare(`INSERT INTO workstreams(slug,title,goal,addresses_json,wiki_path,summary,summary_by,summary_at,next_milestone,next_date,progress,lead,position,archived,updated_by,created_at,updated_at)
    VALUES(@slug,@title,@goal,@addresses_json,@wiki_path,@summary,@summary_by,@summary_at,@next_milestone,@next_date,@progress,@lead,@position,@archived,@updated_by,@created_at,@updated_at)
    ON CONFLICT(slug) DO UPDATE SET title=excluded.title, goal=excluded.goal, addresses_json=excluded.addresses_json, wiki_path=excluded.wiki_path,
      summary=excluded.summary, summary_by=excluded.summary_by, summary_at=excluded.summary_at, next_milestone=excluded.next_milestone, next_date=excluded.next_date, progress=excluded.progress, lead=excluded.lead, position=excluded.position,
      archived=excluded.archived, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
        .run({ wiki_path: null, summary: null, summary_by: null, summary_at: null, next_milestone: null, next_date: null, progress: null, lead: null, ...next });
    return { ok: true, workstream: rowToWorkstream(db.prepare("SELECT * FROM workstreams WHERE slug=?").get(slug) as Record<string, any>), created: !existing };
}
export interface CardAgent {
    handle: string;
    name: string;
    state: "working" | "idle" | "stopped";
    machine: string | null;
}
export interface NowLine {
    kind: "status" | "working";
    handle: string;
    name: string;
    text: string;
    ts: string;
    address: string | null;
    message_id: number | null;
}
export interface WorkstreamCard {
    slug: string;
    title: string;
    goal: string;
    wiki_path: string | null;
    auto: boolean;
    standing: {
        text: string;
        at: string;
        by: string | null;
    } | null;
    standing_stale_at: string | null;
    next: {
        milestone: string;
        date: string | null;
    } | null;
    progress: string | null;
    addresses: {
        address: string;
        label: string;
    }[];
    agents: {
        working: number;
        idle: number;
        stopped: number;
        list: CardAgent[];
    };
    now: NowLine[];
    questions: {
        id: number;
        asker: string;
        name: string;
        question: string;
        urgent: boolean;
    }[];
    last_activity: string | null;
    health: "needs_you" | "moving" | "quiet";
    summary: string | null;
    summary_at: string | null;
    blockers: never[];
    reviews: 0;
    milestone: null;
}
export interface FinishedCard {
    slug: string;
    title: string;
    auto: boolean;
    address: string | null;
    last_activity: string;
}
export interface WorkstreamsOverview {
    generated_at: string;
    workstreams: WorkstreamCard[];
    finished: FinishedCard[];
    also_active: {
        address: string;
        label: string;
        agents: number;
        last_ts: string;
    }[];
}
type Msg = {
    id: number;
    from_handle: string;
    to_addr: string;
    topic: string;
    ts: string;
    body: string;
};
type Group = {
    slug: string;
    title: string;
    goal: string;
    wiki_path: string | null;
    addresses: string[];
    auto: boolean;
    other: boolean;
    ws: Workstream | null;
};
const OTHER = "other-work";
export function workstreamsOverview(db: DB, now = Date.now()): WorkstreamsOverview {
    const streams = listWorkstreams(db, false);
    const since = iso(now - DAY_MS);
    const system = new Set([...SYSTEM_HANDLES, ...residentHandles(db)]);
    const projectNames = new Map((db.prepare("SELECT id, name FROM projects").all() as {
        id: number;
        name: string;
    }[]).map(p => [`project:${p.id}`, p.name]));
    const label = (address: string) => address.startsWith("channel:") ? `#${address.slice(8)}` : `${projectNames.get(address) ?? address.slice(8)} repo`;
    const ms = (v: string | null | undefined) => v ? Date.parse(v) || 0 : 0;
    const messages = db.prepare(`SELECT id, from_handle, to_addr, topic, ts, body FROM ledger_messages
    WHERE ts >= ? AND (to_addr LIKE 'channel:%' OR to_addr LIKE 'project:%') ORDER BY id`).all(since) as Msg[];
    const agentRows = agentPresence(db, db.prepare(AGENTS_QUERY).all(null, null) as Record<string, any>[], now) as Record<string, any>[];
    const agents = new Map(agentRows.filter(a => !a.external).map(a => [a.handle as string, a]));
    const nameOf = (handle: string) => agents.get(handle)?.display_name || handle;
    const person = (handle: string) => !system.has(handle) && agents.has(handle);
    const purposeOf = (handle: string) => { const a = agents.get(handle); return clip(String(a?.purpose || a?.description || ""), 200); };
    const byAddress = new Map<string, Msg[]>();
    for (const m of messages) {
        const list = byAddress.get(m.to_addr);
        if (list)
            list.push(m);
        else
            byAddress.set(m.to_addr, [m]);
    }
    const lastPost = new Map<string, number>();
    for (const m of messages)
        if (person(m.from_handle))
            lastPost.set(m.from_handle, Math.max(lastPost.get(m.from_handle) ?? 0, ms(m.ts)));
    const state = (handle: string): CardAgent["state"] => {
        const a = agents.get(handle)!;
        return a.running ? (ms(a.last_at) > now - ACTIVE_MS ? "working" : "idle") : "stopped";
    };
    const activityOf = (handle: string) => Math.max(agents.get(handle)?.running ? ms(agents.get(handle)!.last_at) : 0, lastPost.get(handle) ?? 0);
    const candidates = [...agents.keys()].filter(h => person(h) && activityOf(h) > now - PARKED_MS).sort();
    const curatedOf = new Map<string, string>();
    for (const ws of streams)
        for (const a of ws.addresses)
            if (!curatedOf.has(a))
                curatedOf.set(a, ws.slug);
    const tallyHome = (pick: (address: string) => string | null, from = 0) => {
        const tally = new Map<string, Map<string, {
            n: number;
            last: number;
        }>>();
        for (const m of messages) {
            if (ms(m.ts) < from)
                continue;
            const key = pick(m.to_addr);
            if (!key || !person(m.from_handle))
                continue;
            const per = tally.get(m.from_handle) ?? new Map();
            tally.set(m.from_handle, per);
            const t = per.get(key) ?? { n: 0, last: 0 };
            t.n++;
            t.last = Math.max(t.last, m.id);
            per.set(key, t);
        }
        const out = new Map<string, string>();
        for (const [handle, per] of tally)
            out.set(handle, [...per.entries()].sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last)[0][0]);
        return out;
    };
    const toCard = (address: string) => curatedOf.get(address) ?? address;
    const statusHome = new Map<string, string>();
    for (const m of messages)
        if (m.topic === "status" && person(m.from_handle) && ms(m.ts) > now - PARKED_MS)
            statusHome.set(m.from_handle, toCard(m.to_addr));
    const curatedRecent = tallyHome(address => curatedOf.get(address) ?? null, now - PARKED_MS);
    const channelRecent = tallyHome(address => curatedOf.has(address) ? null : address, now - PARKED_MS);
    const curatedHome = tallyHome(address => curatedOf.get(address) ?? null);
    const channelHome = tallyHome(address => curatedOf.has(address) ? null : address);
    const sessionProject = (() => {
        if (!tableExists(db, "assignments"))
            return (_: string) => null;
        const q = db.prepare("SELECT project_id FROM assignments WHERE session_id=?");
        return (handle: string): string | null => {
            const a = agents.get(handle);
            if (!a?.session_id || (a.machine && a.session_uuid && ignoredSession(db, a.machine, a.session_uuid)))
                return null;
            const row = q.get(a.session_id) as {
                project_id: number | null;
            } | undefined;
            return row?.project_id != null ? `project:${row.project_id}` : null;
        };
    })();
    const parentOf = new Map<string, string>();
    if (tableExists(db, "launch_parents"))
        for (const r of db.prepare(`SELECT lp.handle parent, ag.handle child FROM launch_parents lp
      JOIN ledger_agents ag ON ag.session_uuid = lp.child_session_uuid LEFT JOIN launches l ON l.id=lp.launch_id
      WHERE lp.kind='agent' AND lp.handle IS NOT NULL${currentParentFilter(db, "lp", "l")} ORDER BY lp.launch_id`).all() as {
            parent: string;
            child: string;
        }[]) {
            if (r.parent !== r.child && person(r.parent))
                parentOf.set(r.child, r.parent);
        }
    const titled = streams.map(ws => ({ slug: ws.slug, re: new RegExp(`(^|[^\\p{L}\\p{N}])${ws.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu") }));
    const homeOf = new Map<string, string>();
    const resolve = (handle: string, depth = 0): string | null => {
        if (homeOf.has(handle))
            return homeOf.get(handle)!;
        const project = sessionProject(handle);
        const direct = statusHome.get(handle) ?? curatedRecent.get(handle) ?? channelRecent.get(handle) ?? curatedHome.get(handle) ?? channelHome.get(handle)
            ?? (project && curatedOf.get(project)) ?? null;
        if (direct)
            return direct;
        const parent = parentOf.get(handle);
        const inherited = parent && depth < 4 ? resolve(parent, depth + 1) : null;
        if (inherited && inherited !== OTHER)
            return inherited;
        const purpose = String(agents.get(handle)?.purpose || "");
        const named = titled.find(t => t.re.test(purpose))?.slug;
        if (named)
            return named;
        if (project) {
            if (!depth)
                inferred.add(handle);
            return project;
        }
        return depth ? null : OTHER;
    };
    const inferred = new Set<string>();
    for (const handle of candidates)
        homeOf.set(handle, resolve(handle) ?? OTHER);
    const perKey = new Map<string, number>();
    for (const key of homeOf.values())
        perKey.set(key, (perKey.get(key) ?? 0) + 1);
    for (const handle of inferred)
        if ((perKey.get(homeOf.get(handle)!) ?? 0) < 2)
            homeOf.set(handle, OTHER);
    const groups = new Map<string, Group>();
    for (const ws of streams)
        groups.set(ws.slug, { slug: ws.slug, title: ws.title, goal: ws.goal,
            wiki_path: ws.wiki_path, addresses: ws.addresses, auto: false, other: false, ws });
    for (const key of new Set(homeOf.values())) {
        if (groups.has(key))
            continue;
        if (key === OTHER) {
            groups.set(OTHER, { slug: OTHER, title: "Other work", goal: "", wiki_path: null, addresses: [], auto: true, other: true, ws: null });
            continue;
        }
        groups.set(key, { slug: key.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), title: key.startsWith("channel:") ? `#${key.slice(8)}` : projectNames.get(key) ?? key.slice(8),
            goal: "", wiki_path: null, addresses: [key], auto: true, other: false, ws: null });
    }
    const openQuestions = tableExists(db, "for_you_questions") ? db.prepare(`SELECT q.id, q.asker, q.question, q.urgent, q.thread_id, q.question_message_id,
      (SELECT to_addr FROM ledger_messages m WHERE m.id = COALESCE(q.thread_id, q.question_message_id)) thread_addr
    FROM for_you_questions q WHERE q.state='open' ORDER BY q.id`).all() as Record<string, any>[] : [];
    const plusOnes = tableExists(db, "for_you_askers") ? db.prepare("SELECT question_id, asker FROM for_you_askers").all() as {
        question_id: number;
        asker: string;
    }[] : [];
    const freshStatus = new Map<string, Msg>();
    for (const m of db.prepare(`SELECT id, from_handle, to_addr, topic, ts, body FROM ledger_messages WHERE topic='status' AND ts >= ?
      AND (to_addr LIKE 'channel:%' OR to_addr LIKE 'project:%' OR to_addr='all') ORDER BY id`).all(iso(now - NOW_MS)) as Msg[])
        if (person(m.from_handle))
            freshStatus.set(m.from_handle, m);
    const cards: WorkstreamCard[] = [];
    for (const [key, g] of groups) {
        const members = candidates.filter(h => homeOf.get(h) === key);
        if (g.auto && !members.length)
            continue;
        const msgs = g.addresses.flatMap(a => byAddress.get(a) ?? []).filter(m => person(m.from_handle)).sort((a, b) => a.id - b.id);
        const list: CardAgent[] = members.map(handle => ({ handle, name: nameOf(handle), state: state(handle), machine: agents.get(handle)!.machine ?? null }))
            .sort((x, y) => rank(x.state) - rank(y.state) || x.name.localeCompare(y.name));
        const statusLines: NowLine[] = members.flatMap(h => {
            const m = freshStatus.get(h);
            return m ? [{ kind: "status" as const, handle: h, name: nameOf(h),
                    text: clip(m.body, 600), ts: m.ts, address: m.to_addr, message_id: m.id }] : [];
        }).sort((a, b) => b.ts.localeCompare(a.ts));
        const workingLines: NowLine[] = list.filter(a => a.state === "working" && !freshStatus.has(a.handle) && purposeOf(a.handle))
            .map(a => ({ kind: "working" as const, handle: a.handle, name: a.name, text: purposeOf(a.handle), ts: agents.get(a.handle)!.last_at, address: null, message_id: null }))
            .sort((a, b) => b.ts.localeCompare(a.ts));
        const memberSet = new Set(members);
        const questions = openQuestions.filter(q => memberSet.has(q.asker) || g.addresses.includes(q.thread_addr)
            || plusOnes.some(p => p.question_id === q.id && memberSet.has(p.asker)))
            .map(q => ({ id: q.id, asker: q.asker, name: nameOf(q.asker), question: clip(q.question, 200), urgent: !!q.urgent }));
        const working = list.filter(a => a.state === "working").length, idle = list.filter(a => a.state === "idle").length;
        const lastMs = Math.max(msgs.length ? ms(msgs[msgs.length - 1].ts) : 0, ...members.map(activityOf));
        const lastActivity = lastMs ? iso(lastMs) : null;
        const recent = lastMs > now - ACTIVE_CARD_MS;
        const ws = g.ws;
        const current = ws?.summary && ws.summary_at && ms(ws.summary_at) > now - STANDING_MS ? ws : null;
        const writer = (by: string | null) => !by ? null : by.startsWith("resident:") ? "Resident" : nameOf(by);
        const goal = g.goal || (g.other ? "" : purposeOf([...members].sort((a, b) => activityOf(b) - activityOf(a))[0] ?? ""));
        cards.push({ slug: g.slug, title: g.title, goal, wiki_path: g.wiki_path, auto: g.auto,
            standing: current ? { text: current.summary!, at: current.summary_at!, by: writer(current.summary_by) } : null,
            standing_stale_at: !current && ws?.summary && ws.summary_at ? ws.summary_at : null,
            next: ws?.next_milestone ? { milestone: ws.next_milestone, date: ws.next_date } : null, progress: ws?.progress ?? null,
            addresses: g.addresses.map(address => ({ address, label: label(address) })),
            agents: { working, idle, stopped: list.length - working - idle, list },
            now: [...statusLines, ...workingLines], questions, last_activity: lastActivity,
            health: questions.length ? "needs_you" : working > 0 || recent ? "moving" : "quiet", summary: current?.summary ?? null, summary_at: current?.summary_at ?? null,
            blockers: [], reviews: 0, milestone: null });
    }
    const isActive = (c: WorkstreamCard) => c.standing !== null || c.agents.working > 0 || c.questions.length > 0 || c.now.length > 0 || ms(c.last_activity) > now - ACTIVE_CARD_MS;
    const position = new Map(streams.map((ws, i) => [ws.slug, i]));
    const order = (a: WorkstreamCard, b: WorkstreamCard) => Number(a.slug === OTHER) - Number(b.slug === OTHER) || Number(b.questions.length > 0) - Number(a.questions.length > 0)
        || Number(a.auto) - Number(b.auto) || (position.get(a.slug) ?? 0) - (position.get(b.slug) ?? 0)
        || Number(b.agents.working > 0) - Number(a.agents.working > 0) || ms(b.last_activity) - ms(a.last_activity);
    const active = cards.filter(isActive).sort(order);
    const finished = cards.filter(c => !isActive(c) && c.slug !== OTHER && ms(c.last_activity) > now - DAY_MS)
        .sort((a, b) => ms(b.last_activity) - ms(a.last_activity))
        .map(c => ({ slug: c.slug, title: c.title, auto: c.auto, address: c.addresses[0]?.address ?? null, last_activity: c.last_activity! }));
    const onCards = new Set(cards.flatMap(c => c.addresses.map(a => a.address)));
    const alsoActive = [...byAddress.entries()]
        .filter(([address]) => !onCards.has(address))
        .map(([address, msgs]) => ({ address, label: label(address), agents: new Set(msgs.map(m => m.from_handle).filter(person)).size, last_ts: msgs[msgs.length - 1].ts }))
        .filter(row => row.agents > 0 && ms(row.last_ts) > now - ACTIVE_CARD_MS)
        .sort((a, b) => b.last_ts.localeCompare(a.last_ts)).slice(0, 12);
    return { generated_at: iso(now), workstreams: active, finished, also_active: alsoActive };
}
const rank = (state: CardAgent["state"]) => state === "working" ? 0 : state === "idle" ? 1 : 2;
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
function changeKey(db: DB, now: number): string {
    const one = (sql: string) => { try {
        return String(Object.values(db.prepare(sql).get() as object)[0] ?? 0);
    }
    catch {
        return "0";
    } };
    return [one("SELECT MAX(id) FROM ledger_messages"), runtimeRevision(db, now), one("SELECT COALESCE(SUM(revision),0) + COUNT(*) FROM for_you_questions"),
        one("SELECT MAX(updated_at) FROM workstreams")].join("|");
}
export function mountWorkstreamsOverview(app: Hono, db: DB): void {
    ensureWorkstreams(db);
    let cache: {
        key: string;
        at: number;
        report: WorkstreamsOverview;
    } | null = null;
    app.get("/api/v1/workstreams/overview", c => {
        const now = Date.now(), key = changeKey(db, now);
        if (!cache || cache.key !== key || now - cache.at >= CACHE_MS)
            cache = { key, at: now, report: workstreamsOverview(db, now) };
        return c.json(cache.report);
    });
}
export function mountWorkstreams(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}): void {
    ensureWorkstreams(db);
    app.get("/api/v1/ledger/workstreams", c => {
        if (!auth(c).ok)
            return c.json({ error: "Authentication required." }, 401);
        return c.json({ workstreams: listWorkstreams(db, c.req.query("archived") !== "0") });
    });
    app.put("/api/v1/ledger/workstreams/:slug", async (c) => {
        const who = auth(c), session = c.req.header("x-earmark-resident-session");
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        const bound = who.machine && session !== undefined
            ? residentSessionBound(db, who.machine, session, (machine, uuid) => ignoredSession(db, machine, uuid)) : { ok: false, reason: "no_resident_session" };
        if (!bound.ok)
            return c.json({ error: "Workstreams are curated by Resident: the hub's machine token with x-earmark-resident-session.", reason: bound.reason }, 403);
        let body: any = null;
        try {
            body = await c.req.json();
        }
        catch {
            body = null;
        }
        const result = saveWorkstream(db, c.req.param("slug"), body, `resident:${session}`);
        if (!result.ok)
            return c.json({ error: result.error }, 400);
        return c.json({ ok: true, created: result.created, workstream: result.workstream }, result.created ? 201 : 200);
    });
    app.put("/api/v1/ledger/workstreams/:slug/standing", async (c) => {
        const who = auth(c);
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        if (!who.machine)
            return c.json({ error: "Leads set this with their machine token." }, 403);
        let body: any = null;
        try {
            body = await c.req.json();
        }
        catch {
            body = null;
        }
        if (!body || typeof body !== "object" || Array.isArray(body))
            return c.json({ error: "Send a JSON object." }, 400);
        const agent = agentOnMachine(db, who.machine, body);
        if (typeof agent === "string")
            return c.json({ error: agent }, 403);
        const slug = c.req.param("slug");
        const ws = listWorkstreams(db).find(w => w.slug === slug);
        if (!ws)
            return c.json({ error: "No such project. Resident curates the list." }, 404);
        if (agent.handle !== ws.lead && !residentHandles(db).includes(agent.handle))
            return c.json({ error: `Only this project's lead sets its standing${ws.lead ? ` (@${ws.lead})` : ""}. Ask Resident to change the lead.` }, 403);
        const fields = Object.fromEntries(["summary", "next_milestone", "next_date", "progress"].filter(k => k in body).map(k => [k, body[k]]));
        if (!Object.keys(fields).length)
            return c.json({ error: "Send summary, next_milestone, next_date or progress." }, 400);
        const result = saveWorkstream(db, slug, fields, agent.handle);
        if (!result.ok)
            return c.json({ error: result.error }, 400);
        return c.json({ ok: true, workstream: result.workstream });
    });
}
