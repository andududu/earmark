import type { Context, Hono } from "hono";
import { loadPricing, type DB } from "./db.js";
import { ownerStatsReader } from "./stats-reader.js";
import { OwnerStatsPreviews } from "./stats-previews.js";
import { isPriced } from "./pricing.js";
import { incognitoPath } from "./ignore.js";
import { ensureSessionPathEvidenceSchema, sessionPathExcluded, sessionPathObservations } from "./path-evidence.js";
import type { InternalActorResolution } from "./trusted-internal-actor.js";
export const STATS_DAYS = [7, 30, 90] as const;
export const STATS_HOURS = [24] as const;
const GLANCE_DAYS = 30;
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const CACHE_MS = 60000;
const TOP_AGENTS = 50;
export interface Usage {
    cost: number;
    tokens: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    sessions: number;
}
export interface StatsRow extends Usage {
    key: string;
    label: string;
}
export interface AgentRow extends Usage {
    handle: string;
    name: string;
    machine: string | null;
    harness: string | null;
}
export interface DayRow {
    day: string;
    cost: number;
    tokens: number;
    by_harness: Record<string, number>;
}
export interface StatsReport {
    generated_at: string;
    days: number;
    tz: number;
    from: string;
    to: string;
    hours: number | null;
    glance: {
        today: Usage;
        week: Usage;
        month: Usage;
    };
    by_day: DayRow[];
    totals: Usage;
    by_agent: AgentRow[];
    unregistered: Usage;
    other_agents: Usage & {
        agents: number;
    };
    unpriced: {
        model: string;
        tokens: number;
        sessions: number;
    }[];
    by_harness: StatsRow[];
    by_model: StatsRow[];
    by_device: StatsRow[];
    by_project: StatsRow[];
}
type Grain = {
    day: string;
    hour?: string;
    recent?: number;
    session_id: string;
    model: string;
    cost: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
};
type SessionInfo = {
    id: string;
    harness: string;
    machine: string | null;
    project_id: number | null;
    project: string | null;
    handle: string | null;
    name: string | null;
};
class Bucket {
    cost = 0;
    input = 0;
    output = 0;
    cache_read = 0;
    cache_write = 0;
    readonly ids = new Set<string>();
    add(g: Grain) {
        this.cost += g.cost;
        this.input += g.input;
        this.output += g.output;
        this.cache_read += g.cache_read;
        this.cache_write += g.cache_write;
        this.ids.add(g.session_id);
    }
    usage(): Usage {
        return { cost: round(this.cost), tokens: this.input + this.output + this.cache_read + this.cache_write, input: this.input,
            output: this.output, cache_read: this.cache_read, cache_write: this.cache_write, sessions: this.ids.size };
    }
}
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export function statsParams(days: string | undefined, tz: string | undefined, hours?: string): {
    days: number;
    tz: number;
    hours: number | null;
} | null {
    const d = days === undefined ? 30 : Number(days);
    const z = tz === undefined ? 0 : Number(tz);
    if (!Number.isInteger(z) || z < -840 || z > 840)
        return null;
    if (hours !== undefined) {
        const h = Number(hours);
        return days === undefined && STATS_HOURS.includes(h as (typeof STATS_HOURS)[number]) ? { days: 1, tz: z, hours: h } : null;
    }
    if (!STATS_DAYS.includes(d as (typeof STATS_DAYS)[number]))
        return null;
    return { days: d, tz: z, hours: null };
}
export function statsReport(db: DB, { days, tz, hours = null, now = Date.now(), sessionIds }: {
    days: number;
    tz: number;
    hours?: number | null;
    now?: number;
    sessionIds?: readonly string[];
}): StatsReport {
    const scope = sessionIds === undefined ? "" : " AND e.session_id IN (SELECT value FROM json_each(@sessionIds))";
    const scopeArgs = sessionIds === undefined ? {} : { sessionIds: JSON.stringify(sessionIds) };
    const shift = tz * 60000;
    const today = Math.floor((now + shift) / DAY_MS) * DAY_MS - shift;
    const span = Math.max(days, GLANCE_DAYS);
    const from = new Date(today - (span - 1) * DAY_MS).toISOString();
    const to = new Date(today + DAY_MS).toISOString();
    const cutMs = hours === null ? null : now - hours * HOUR_MS;
    const cut = cutMs === null ? null : new Date(cutMs).toISOString();
    const end = cut === null ? null : new Date(now).toISOString();
    const instant = "strftime('%Y-%m-%dT%H:%M:%fZ', e.ts)";
    const inWindow = `${instant} BETWEEN @cut AND @end`;
    const rolling = cut === null ? "" : `strftime('%Y-%m-%dT%H', e.ts, @shift) hour, ${inWindow} recent, `;
    const grains = db.prepare(`SELECT strftime('%Y-%m-%d', e.ts, @shift) day, ${rolling}e.session_id, e.model,
            SUM(e.cost_usd) cost, SUM(MAX(e.input_tokens - e.cached_input_tokens, 0)) input, SUM(e.output_tokens) output,
            SUM(e.cache_read_tokens + e.cached_input_tokens) cache_read, SUM(e.cache_w5m_tokens + e.cache_w1h_tokens) cache_write
     FROM events e WHERE e.ts >= @from AND e.ts < @to${scope}
     GROUP BY day, ${cut === null ? "" : "hour, recent, "}e.session_id, e.model`).all({ ...scopeArgs, from, to: cut === null ? to : new Date(today + 2 * DAY_MS).toISOString(), shift: `${tz >= 0 ? "+" : ""}${tz} minutes`, ...(cut === null ? {} : { cut, end }) }) as Grain[];
    const agentBySession = new Map<string, {
        handle: string;
        name: string;
    }>();
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_agents'").get()) {
        const named = db.prepare("SELECT 1 FROM pragma_table_info('ledger_agents') WHERE name='display_name'").get() !== undefined;
        const agentRows = db.prepare(`SELECT handle, ${named ? "COALESCE(display_name, handle)" : "handle"} name, session_uuid FROM ledger_agents
      WHERE session_uuid IS NOT NULL ORDER BY handle`).all() as {
            handle: string;
            name: string;
            session_uuid: string;
        }[];
        for (const a of agentRows)
            if (!agentBySession.has(a.session_uuid))
                agentBySession.set(a.session_uuid, a);
    }
    const sessions = new Map<string, SessionInfo>();
    const info = db.prepare(`SELECT s.id, s.harness, s.session_uuid, m.name machine, p.id project_id, p.name project
     FROM json_each(@ids) j JOIN sessions s ON s.id = j.value LEFT JOIN machines m ON m.id = s.machine_id
     LEFT JOIN assignments a ON a.session_id = s.id LEFT JOIN projects p ON p.id = a.project_id`).all({ ids: JSON.stringify([...new Set(grains.map(g => g.session_id))]) }) as (SessionInfo & {
        session_uuid: string;
    })[];
    for (const row of info) {
        const agent = agentBySession.get(row.session_uuid);
        sessions.set(row.id, { ...row, handle: agent?.handle ?? null, name: agent?.name ?? null });
    }
    const firstDay = isoDay(today + shift - (days - 1) * DAY_MS);
    const weekDay = isoDay(today + shift - 6 * DAY_MS);
    const monthDay = isoDay(today + shift - (GLANCE_DAYS - 1) * DAY_MS);
    const todayDay = isoDay(today + shift);
    const glance = { today: new Bucket(), week: new Bucket(), month: new Bucket() };
    const totals = new Bucket(), unregistered = new Bucket();
    const dayRows = new Map<string, {
        bucket: Bucket;
        harness: Map<string, number>;
    }>();
    if (cutMs === null)
        for (let d = 0; d < days; d++)
            dayRows.set(isoDay(today + shift - (days - 1 - d) * DAY_MS), { bucket: new Bucket(), harness: new Map() });
    else
        for (let h = Math.floor((cutMs + shift) / HOUR_MS); h <= Math.floor((now + shift) / HOUR_MS); h++)
            dayRows.set(new Date(h * HOUR_MS).toISOString().slice(0, 13), { bucket: new Bucket(), harness: new Map() });
    const groups = { harness: new Map<string, Bucket>(), model: new Map<string, Bucket>(), device: new Map<string, Bucket>(), project: new Map<string, Bucket>() };
    const labels = new Map<string, string>();
    const agents = new Map<string, {
        bucket: Bucket;
        name: string;
        machine: string | null;
        harness: string | null;
    }>();
    const into = (map: Map<string, Bucket>, key: string) => { let b = map.get(key); if (!b)
        map.set(key, b = new Bucket()); return b; };
    for (const g of grains) {
        const s = sessions.get(g.session_id);
        const harness = s?.harness ?? g.session_id.split(":")[1] ?? "unknown";
        if (g.day >= monthDay && g.day <= todayDay)
            glance.month.add(g);
        if (g.day >= weekDay && g.day <= todayDay)
            glance.week.add(g);
        if (g.day === todayDay)
            glance.today.add(g);
        if (cutMs === null ? g.day < firstDay : !g.recent)
            continue;
        totals.add(g);
        const day = dayRows.get(g.hour ?? g.day);
        if (day) {
            day.bucket.add(g);
            day.harness.set(harness, (day.harness.get(harness) ?? 0) + g.cost);
        }
        into(groups.harness, harness).add(g);
        into(groups.model, g.model || "unknown").add(g);
        into(groups.device, s?.machine ?? "unknown").add(g);
        const project = s?.project_id == null ? "none" : String(s.project_id);
        labels.set(`project:${project}`, s?.project ?? "Unassigned");
        into(groups.project, project).add(g);
        if (s?.handle) {
            let a = agents.get(s.handle);
            if (!a)
                agents.set(s.handle, a = { bucket: new Bucket(), name: s.name ?? s.handle, machine: s.machine, harness: s.harness });
            a.bucket.add(g);
        }
        else
            unregistered.add(g);
    }
    const pricing = loadPricing(db);
    const unpriced = (db.prepare(`SELECT e.model, SUM(MAX(e.input_tokens - e.cached_input_tokens, 0) + e.output_tokens + e.cache_read_tokens + e.cached_input_tokens
              + e.cache_w5m_tokens + e.cache_w1h_tokens) tokens, COUNT(DISTINCT e.session_id) sessions
     FROM events e WHERE ${cut === null ? "e.ts >= @from AND e.ts < @to" : inWindow} AND e.cost_src = 'imputed'${scope} GROUP BY e.model`).all({ ...scopeArgs, ...(cut === null ? { from: new Date(today - (days - 1) * DAY_MS).toISOString(), to } : { cut, end }) }) as {
        model: string;
        tokens: number;
        sessions: number;
    }[])
        .filter(u => !isPriced(u.model, pricing))
        .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
    const ranked = [...agents].map(([handle, a]) => ({ handle, name: a.name, machine: a.machine, harness: a.harness, bucket: a.bucket, ...a.bucket.usage() }))
        .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.handle.localeCompare(b.handle));
    const other = new Bucket();
    for (const a of ranked.slice(TOP_AGENTS)) {
        other.cost += a.bucket.cost;
        other.input += a.bucket.input;
        other.output += a.bucket.output;
        other.cache_read += a.bucket.cache_read;
        other.cache_write += a.bucket.cache_write;
        for (const id of a.bucket.ids)
            other.ids.add(id);
    }
    const rows = (map: Map<string, Bucket>, label: (key: string) => string): StatsRow[] => [...map].map(([key, b]) => ({ key, label: label(key), ...b.usage() }))
        .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.key.localeCompare(b.key));
    return {
        generated_at: new Date(now).toISOString(), days, tz, hours,
        from: cut ?? new Date(today - (days - 1) * DAY_MS).toISOString(), to: end ?? to,
        glance: { today: glance.today.usage(), week: glance.week.usage(), month: glance.month.usage() },
        by_day: [...dayRows].map(([day, { bucket, harness }]) => {
            const u = bucket.usage();
            return { day, cost: u.cost, tokens: u.tokens, by_harness: Object.fromEntries([...harness].map(([h, c]) => [h, round(c)])) };
        }),
        totals: totals.usage(),
        by_agent: ranked.slice(0, TOP_AGENTS).map(({ bucket: _b, ...row }) => row),
        unregistered: unregistered.usage(),
        other_agents: { ...other.usage(), agents: Math.max(0, ranked.length - TOP_AGENTS) },
        unpriced,
        by_harness: rows(groups.harness, key => key),
        by_model: rows(groups.model, key => key),
        by_device: rows(groups.device, key => key),
        by_project: rows(groups.project, key => labels.get(`project:${key}`) ?? key),
    };
}
function operationalSessionIds(db: DB, ownDevices: readonly string[], days: number, tz: number, hours: number | null, now: number): string[] {
    const today = Math.floor((now + tz * 60000) / DAY_MS) * DAY_MS - tz * 60000;
    const from = new Date(today - (Math.max(days, GLANCE_DAYS) - 1) * DAY_MS).toISOString();
    const to = new Date(today + (hours === null ? 1 : 2) * DAY_MS).toISOString();
    const rows = db.prepare(`SELECT s.id,s.machine_id,s.session_uuid,s.cwd,m.name machine,
    COALESCE(p.hidden,0) hidden,COALESCE(p.ignored,0) ignored
    FROM (SELECT DISTINCT session_id FROM events WHERE ts>=? AND ts<?) e
    JOIN sessions s ON s.id=e.session_id JOIN machines m ON m.id=s.machine_id
    LEFT JOIN assignments a ON a.session_id=s.id LEFT JOIN projects p ON p.id=a.project_id`).all(from, to) as {
        id: string;
        machine_id: number;
        session_uuid: string;
        cwd: string | null;
        machine: string;
        hidden: number;
        ignored: number;
    }[];
    const ignored = db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND lower(session_uuid)=lower(?)");
    const incognito = db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND lower(session_uuid)=lower(?)");
    const privateAgent = db.prepare(`SELECT 1 FROM ledger_agents a WHERE a.machine=? AND lower(a.session_uuid)=lower(?)
    AND (a.external IS NOT 0 OR EXISTS(SELECT 1 FROM access_tokens t WHERE t.agent_handle=a.handle)
      OR EXISTS(SELECT 1 FROM incognito_chats i WHERE i.handle=a.handle))`);
    return rows.filter(s => {
        if (!ownDevices.some(d => d.toLowerCase() === s.machine.toLowerCase()) || s.hidden || s.ignored)
            return false;
        if (ignored.get(s.machine, s.session_uuid))
            return false;
        if (incognito.get(s.machine, s.session_uuid))
            return false;
        if (privateAgent.get(s.machine, s.session_uuid))
            return false;
        const key = s.id.slice(String(s.machine_id).length + 1);
        const paths = sessionPathObservations(db, s.machine_id, key);
        return !incognitoPath(s.cwd) && !paths.some(p => incognitoPath(p.originalPath) || incognitoPath(p.canonicalPath))
            && !sessionPathExcluded(db, s.machine_id, s.machine, key, s.cwd);
    }).map(s => s.id);
}
const OPERATIONAL_CACHE_MS = 15000;
const PRIVACY_TRIGGER_VERSION = 1;
const PRIVACY_REVISION = "stats_operational_privacy_revision";
function installStatsPrivacyRevision(db: DB): void {
    ensureSessionPathEvidenceSchema(db);
    db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES(?, '0')").run(PRIVACY_REVISION);
    const dependencies: Record<string, string[]> = {
        machines: ["id", "name"],
        sessions: ["id", "machine_id", "session_uuid", "cwd"],
        assignments: ["session_id", "project_id"],
        projects: ["id", "hidden", "ignored"],
        ledger_agents: ["handle", "machine", "session_uuid", "external"],
        access_tokens: ["agent_handle"],
        incognito_chats: ["handle", "machine", "session_uuid", "cwd"],
        ignored_sessions: ["machine", "session_key", "session_uuid"],
        ignored_folders: ["machine", "path"],
        session_path_evidence: ["machine_id", "session_key", "original_path", "canonical_path"],
        policy_path_evidence: ["machine", "folder_path", "canonical_path"],
    };
    db.transaction(() => {
        for (const [table, columns] of Object.entries(dependencies)) {
            const effect = `UPDATE meta SET v=CAST(v AS INTEGER)+1 WHERE k='${PRIVACY_REVISION}';`;
            db.exec(`CREATE TRIGGER IF NOT EXISTS stats_privacy_v${PRIVACY_TRIGGER_VERSION}_${table}_insert AFTER INSERT ON ${table} BEGIN ${effect} END;
        CREATE TRIGGER IF NOT EXISTS stats_privacy_v${PRIVACY_TRIGGER_VERSION}_${table}_delete AFTER DELETE ON ${table} BEGIN ${effect} END;
        CREATE TRIGGER IF NOT EXISTS stats_privacy_v${PRIVACY_TRIGGER_VERSION}_${table}_update AFTER UPDATE OF ${columns.join(",")} ON ${table}
        WHEN ${columns.map(c => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")}
        BEGIN ${effect} END;`);
        }
    })();
}
const ownerPreviews = new WeakMap<DB, {
    previews: OwnerStatsPreviews;
    stop: () => void;
}>();
export function noteStatsDashboardOpen(db: DB): void {
    ownerPreviews.get(db)?.previews.dashboardOpened();
}
export function startStatsPrewarm(db: DB): () => void {
    const owner = ownerPreviews.get(db);
    if (!owner)
        return () => { };
    let warnAfter = 0;
    const stop = () => { clearInterval(timer); clearTimeout(startup); owner.stop(); };
    const check = (work: () => void) => {
        if (!db.open)
            return stop();
        try {
            work();
        }
        catch {
            const now = Date.now();
            if (now >= warnAfter) {
                warnAfter = now + 60000;
                console.warn("earmark: Stats preview maintenance unavailable; will retry");
            }
        }
    };
    const timer = setInterval(() => check(() => owner.previews.maintain()), 1000);
    const startup = setTimeout(() => check(() => owner.previews.startupWarm()), 60000);
    timer.unref();
    startup.unref();
    return stop;
}
function operationalProjection(report: StatsReport) {
    return { generated_at: report.generated_at, days: report.days, tz: report.tz, hours: report.hours,
        from: report.from, to: report.to, totals: report.totals, glance: report.glance,
        by_day: report.by_day.map(({ day, cost, tokens }) => ({ day, cost, tokens })) };
}
export function mountStats(app: Hono, db: DB, options?: {
    internalReader: (c: Context) => InternalActorResolution;
    ownDevices: () => readonly string[];
}): void {
    let previews: OwnerStatsPreviews;
    const readOwner = db.memory ? null : ownerStatsReader(db.name, { concurrency: 1, onIdle: () => previews?.resume() });
    const cache = new Map<string, {
        at: number;
        report: StatsReport;
    }>();
    const operationalCache = new Map<string, {
        at: number;
        stamp: string;
        report: ReturnType<typeof operationalProjection>;
    }>();
    if (options)
        installStatsPrivacyRevision(db);
    const privacyRevision = db.prepare("SELECT v FROM meta WHERE k=?");
    const stamp = (devices: readonly string[]) => JSON.stringify([
        (privacyRevision.get(PRIVACY_REVISION) as {
            v: string;
        } | undefined)?.v, devices,
    ]);
    const exclusions = [
        "SELECT machine,session_key,session_uuid FROM ignored_sessions ORDER BY machine,session_key",
        "SELECT machine,path FROM ignored_folders ORDER BY machine,path",
        "SELECT e.machine,e.folder_path,e.canonical_path,e.status FROM policy_path_evidence e JOIN ignored_folders f ON f.machine=e.machine AND f.path=e.folder_path ORDER BY e.machine,e.folder_path,e.canonical_path",
        "SELECT handle,machine,session_uuid,cwd FROM incognito_chats ORDER BY handle",
        "SELECT id,hidden,ignored FROM projects WHERE hidden!=0 OR ignored!=0 ORDER BY id",
    ].map(sql => db.prepare(sql));
    const ownerRevision = db.transaction(() => JSON.stringify(exclusions.map(read => read.all())));
    previews = new OwnerStatsPreviews(params => {
        if (!db.open)
            return Promise.reject(new Error("Stats are unavailable."));
        return readOwner ? readOwner(`preview|${params.hours ?? params.days}|${params.tz}`, params)
            : Promise.resolve().then(() => statsReport(db, params));
    }, { revision: () => db.open ? ownerRevision() : "closed",
        generation: () => db.open ? String((privacyRevision.get(PRIVACY_REVISION) as {
            v: string;
        } | undefined)?.v) : "closed",
        canPrewarm: () => db.open && !readOwner?.busy() });
    ownerPreviews.set(db, { previews, stop: () => { previews.stop(); readOwner?.stop(); } });
    app.get("/api/v1/stats", async (c) => {
        const bearer = /^Bearer(?:\s|$)/i.test(c.req.header("authorization") ?? "");
        const reader = bearer ? options?.internalReader(c) : undefined;
        if (bearer && !reader?.ok)
            return c.json({ error: "trusted internal actor required" }, 403);
        const preview = c.req.query("preview");
        if (preview !== undefined && preview !== "1")
            return c.json({ error: "preview must be 1" }, 400);
        if (preview && bearer)
            return c.json({ error: "owner preview required" }, 403);
        const opening = c.req.query("refresh");
        if (opening !== undefined && (!preview || opening !== "1"))
            return c.json({ error: "refresh requires preview=1" }, 400);
        const params = statsParams(c.req.query("days"), c.req.query("tz"), c.req.query("hours"));
        if (!params)
            return c.json({ error: `days must be one of ${STATS_DAYS.join(", ")}, or hours ${STATS_HOURS.join(", ")} instead; tz is minutes east of UTC (-840 to 840)` }, 400);
        const now = Date.now();
        if (reader?.ok) {
            c.header("Cache-Control", "no-store");
            const devices = options!.ownDevices();
            const revision = stamp(devices);
            const key = `${params.hours ? `${params.hours}h` : params.days}|${params.tz}`;
            const hit = operationalCache.get(key);
            const dayOf = (ms: number) => Math.floor((ms + params.tz * 60000) / DAY_MS);
            if (hit && hit.stamp === revision && now - hit.at < OPERATIONAL_CACHE_MS && dayOf(hit.at) === dayOf(now))
                return c.json({ projection: "operational", actor: reader.actor, ...hit.report });
            const report = db.transaction(() => operationalProjection(statsReport(db, { ...params, now,
                sessionIds: operationalSessionIds(db, devices, params.days, params.tz, params.hours, now) })))();
            for (const [k, v] of operationalCache)
                if (now - v.at >= OPERATIONAL_CACHE_MS)
                    operationalCache.delete(k);
            if (revision === stamp(devices))
                operationalCache.set(key, { at: now, stamp: revision, report });
            return c.json({ projection: "operational", actor: reader.actor, ...report });
        }
        if (preview) {
            c.header("Cache-Control", "no-store");
            try {
                const report = previews.peek(params, opening === "1");
                if (!report && opening === "1")
                    return c.json(await previews.complete(params));
                return report ? c.json(report) : c.json({ pending: true }, 202);
            }
            catch {
                return c.json({ error: "Stats are unavailable. Please try again." }, 503);
            }
        }
        const latestEvent = () => (db.prepare("SELECT MAX(rowid) n FROM events").get() as {
            n: number | null;
        }).n ?? 0;
        const latest = latestEvent();
        const key = `${params.hours ? `${params.hours}h` : params.days}|${params.tz}|${latest}`;
        const hit = cache.get(key);
        const dayOf = (ms: number) => Math.floor((ms + params.tz * 60000) / DAY_MS);
        if (hit && now - hit.at < CACHE_MS && dayOf(hit.at) === dayOf(now))
            return c.json(hit.report);
        let report: StatsReport;
        try {
            report = readOwner ? await readOwner(`${key}|${dayOf(now)}`, { ...params, now }) : statsReport(db, { ...params, now });
        }
        catch {
            c.header("Cache-Control", "no-store");
            return c.json({ error: "Stats are unavailable. Please try again." }, 503);
        }
        if (readOwner && (latestEvent() !== latest || dayOf(Date.now()) !== dayOf(now)))
            return c.json(report);
        for (const [k, v] of cache)
            if (now - v.at >= CACHE_MS || k.split("|").slice(0, 2).join("|") === key.split("|").slice(0, 2).join("|"))
                cache.delete(k);
        cache.set(key, { at: Date.parse(report.generated_at), report });
        return c.json(report);
    });
}
