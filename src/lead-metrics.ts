import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor } from "./trusted-internal-actor.js";
import { ensureIdleLeadSchema } from "./idle-leads.js";
export const BURST_GAP_MS = 15 * 60000;
export const METRIC_DAYS = [1, 7, 30, 90] as const;
export const MAX_CORRECTION_WEEKS = 26;
const MAX_COUNT = 10000;
const MAX_BODY_BYTES = 4096;
const TOP_LEADS = 10;
const WEEK_MS = 7 * 86400000;
export function ensureLeadMetricsSchema(db: DB): void {
    ensureIdleLeadSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS owner_corrections (week TEXT PRIMARY KEY, count INTEGER NOT NULL, reported_by TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS owner_corrections_reports (id INTEGER PRIMARY KEY, week TEXT NOT NULL, count INTEGER NOT NULL,
      reported_by TEXT NOT NULL, actor_json TEXT NOT NULL, reported_at TEXT NOT NULL)`);
}
const tableExists = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const ms = (iso: string | null | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : NaN; };
export function weekStart(date: unknown): string | null {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
        return null;
    const t = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date)
        return null;
    const d = new Date(t);
    return new Date(t - ((d.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
}
export type LeadBurstRow = {
    handle: string;
    launches: number;
    tasks: number;
    max: number;
    five_plus: number;
};
export type LeadMetrics = {
    generated_at: string;
    days: number;
    helpers: {
        launches: number;
        tasks: number;
        median: number;
        max: number;
        five_plus: number;
        leads: LeadBurstRow[];
        other_leads: number;
    };
    idle: {
        minutes: number;
        leads: {
            handle: string;
            minutes: number;
        }[];
        passes: number;
        since: string | null;
    };
    corrections: {
        week: string;
        count: number;
    }[];
};
export function bursts(times: number[]): number[] {
    const sizes: number[] = [];
    let last = NaN;
    for (const t of [...times].sort((a, b) => a - b)) {
        if (Number.isFinite(last) && t - last <= BURST_GAP_MS)
            sizes[sizes.length - 1]++;
        else
            sizes.push(1);
        last = t;
    }
    return sizes;
}
const median = (n: number[]) => { if (!n.length)
    return 0; const s = [...n].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export function leadMetrics(db: DB, { days, now = Date.now() }: {
    days: number;
    now?: number;
}): LeadMetrics {
    ensureLeadMetricsSchema(db);
    const sinceMs = now - days * 86400000, since = new Date(sinceMs).toISOString();
    const byLead = new Map<string, number[]>();
    if (tableExists(db, "launch_parents") && tableExists(db, "launches")) {
        const agents = tableExists(db, "ledger_agents")
            ? new Map((db.prepare("SELECT handle,lower(session_uuid) s FROM ledger_agents WHERE session_uuid IS NOT NULL ORDER BY handle DESC").all() as {
                handle: string;
                s: string;
            }[]).map(a => [a.s, a.handle]))
            : new Map<string, string>();
        const rows = db.prepare(`SELECT p.handle, p.session_uuid, l.created_at at FROM launch_parents p JOIN launches l ON l.id=p.launch_id
      WHERE p.kind='agent' AND l.status!='failed' AND l.created_at>=? ORDER BY l.created_at`).all(since) as {
            handle: string | null;
            session_uuid: string | null;
            at: string;
        }[];
        for (const r of rows) {
            const lead = r.handle ?? (r.session_uuid ? agents.get(r.session_uuid.toLowerCase()) : null) ?? (r.session_uuid ? `session:${r.session_uuid.slice(0, 8)}` : null);
            const t = ms(r.at);
            if (!lead || !Number.isFinite(t) || t < sinceMs)
                continue;
            (byLead.get(lead) ?? byLead.set(lead, []).get(lead)!).push(t);
        }
    }
    const per = [...byLead].map(([handle, times]) => {
        const sizes = bursts(times);
        return { handle, launches: times.length, tasks: sizes.length, max: Math.max(...sizes), five_plus: sizes.filter(s => s >= 5).length, sizes };
    })
        .sort((a, b) => b.tasks - a.tasks || b.launches - a.launches || a.handle.localeCompare(b.handle));
    const all = per.flatMap(p => p.sizes);
    const idleRows = db.prepare(`SELECT m.handle, SUM(m.minutes) minutes FROM idle_lead_minutes m JOIN idle_lead_passes p ON p.id=m.pass_id
    WHERE p.at>=? GROUP BY m.handle ORDER BY minutes DESC, m.handle`).all(sinceMs) as {
        handle: string;
        minutes: number;
    }[];
    const passes = db.prepare("SELECT COUNT(*) n, MIN(at) first FROM idle_lead_passes").get() as {
        n: number;
        first: number | null;
    };
    const inWindow = (db.prepare("SELECT COUNT(*) n FROM idle_lead_passes WHERE at>=?").get(sinceMs) as {
        n: number;
    }).n;
    const thisWeek = weekStart(new Date(now).toISOString().slice(0, 10))!;
    const weeks = Math.min(MAX_CORRECTION_WEEKS, Math.max(4, Math.ceil(days / 7) + 1));
    const first = new Date(Date.parse(`${thisWeek}T00:00:00Z`) - (weeks - 1) * WEEK_MS).toISOString().slice(0, 10);
    const stored = new Map((db.prepare("SELECT week,count FROM owner_corrections WHERE week>=? AND week<=?").all(first, thisWeek) as {
        week: string;
        count: number;
    }[]).map(r => [r.week, r.count]));
    const corrections: {
        week: string;
        count: number;
    }[] = [];
    for (let i = 0; i < weeks; i++) {
        const week = new Date(Date.parse(`${first}T00:00:00Z`) + i * WEEK_MS).toISOString().slice(0, 10);
        if (stored.has(week))
            corrections.push({ week, count: stored.get(week)! });
    }
    return {
        generated_at: new Date(now).toISOString(), days,
        helpers: { launches: per.reduce((s, p) => s + p.launches, 0), tasks: all.length, median: median(all), max: all.length ? Math.max(...all) : 0,
            five_plus: all.filter(s => s >= 5).length,
            leads: per.slice(0, TOP_LEADS).map(({ sizes: _s, ...row }) => row), other_leads: Math.max(0, per.length - TOP_LEADS) },
        idle: { minutes: idleRows.reduce((s, r) => s + r.minutes, 0), leads: idleRows.slice(0, TOP_LEADS), passes: inWindow,
            since: passes.first === null ? null : new Date(passes.first).toISOString() },
        corrections,
    };
}
export function mountLeadMetrics(app: Hono, db: DB): void {
    app.get("/api/v1/stats/leads", c => {
        const days = Number(c.req.query("days") ?? 7);
        if (!METRIC_DAYS.includes(days as (typeof METRIC_DAYS)[number]))
            return c.json({ error: `days must be one of ${METRIC_DAYS.join(", ")}` }, 400);
        return c.json(leadMetrics(db, { days }));
    });
}
export function mountLeadMetricsFeed(app: Hono, db: DB, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}, policy: {
    ownDevices: () => readonly string[];
    systemSenders: () => readonly string[];
} = { ownDevices: () => [], systemSenders: () => [] }): void {
    app.put("/api/v1/ledger/metrics/corrections", async (c) => {
        const initial = authMachine(c);
        if (!initial.ok || !initial.machine)
            return c.json({ error: "A machine token is required." }, 401);
        const raw = await c.req.text().catch(() => "");
        if (Buffer.byteLength(raw) > MAX_BODY_BYTES)
            return c.json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
        let b: Record<string, unknown> | null = null;
        try {
            const v = JSON.parse(raw);
            b = v && typeof v === "object" && !Array.isArray(v) ? v : null;
        }
        catch {
            b = null;
        }
        const assistantNow = () => {
            const auth = authMachine(c), binding = residentBinding(db);
            return auth.ok && auth.machine && binding && b?.from === binding.handle
                && (b.session == null || b.session === binding.sessionUuid) && residentSessionBound(db, auth.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s)).ok
                ? { kind: "resident" as const, machine: auth.machine, handle: binding.handle, session: binding.sessionUuid, harness: binding.harness } : null;
        };
        const assistant = assistantNow();
        const resolved = assistant ? null : resolveTrustedInternalActor(db, authMachine(c), policy.ownDevices(), { from: b?.from, session: b?.session }, policy.systemSenders());
        const actor = assistant ?? (resolved?.ok ? resolved.actor : null);
        if (!actor)
            return c.json({ error: "Corrections require a bound resident or trusted internal actor.", reason: resolved && !resolved.ok ? resolved.reason : "unauthorized" }, 403);
        if (!b || Object.keys(b).some(k => !["from", "session", "weeks"].includes(k)))
            return c.json({ error: "Supply only from, session and weeks." }, 400);
        const list = b.weeks;
        if (!Array.isArray(list) || !list.length || list.length > MAX_CORRECTION_WEEKS)
            return c.json({ error: `weeks is a list of 1 to ${MAX_CORRECTION_WEEKS} {week, count}` }, 400);
        const entries = new Map<string, number>();
        for (const w of list) {
            const week = weekStart((w as {
                week?: unknown;
            })?.week), count = (w as {
                count?: unknown;
            })?.count;
            if (!week || !Number.isInteger(count) || (count as number) < 0 || (count as number) > MAX_COUNT)
                return c.json({ error: `each week needs a date (YYYY-MM-DD) and a whole count from 0 to ${MAX_COUNT}` }, 400);
            entries.set(week, count as number);
        }
        ensureLeadMetricsSchema(db);
        const now = new Date().toISOString(), put = db.prepare(`INSERT INTO owner_corrections(week,count,reported_by,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(week) DO UPDATE SET count=excluded.count, reported_by=excluded.reported_by, updated_at=excluded.updated_at`);
        return db.transaction(() => {
            const current = actor.kind === "internal"
                ? recheckTrustedInternalActor(db, () => authMachine(c), policy.ownDevices, actor, policy.systemSenders)
                : { ok: JSON.stringify(assistantNow()) === JSON.stringify(actor) };
            if (!current.ok)
                return c.json({ error: "Corrections editor authorization changed." }, 403);
            const audit = db.prepare("INSERT INTO owner_corrections_reports(week,count,reported_by,actor_json,reported_at) VALUES(?,?,?,?,?)");
            for (const [week, count] of entries) {
                put.run(week, count, actor.handle, now);
                audit.run(week, count, actor.handle, JSON.stringify(actor), now);
            }
            return c.json({ ok: true, weeks: [...entries].map(([week, count]) => ({ week, count })) });
        })();
    });
}
