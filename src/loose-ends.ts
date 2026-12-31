import { setImmediate } from "node:timers/promises";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import type { EarmarkConfig } from "./types.js";
import { scanUnreadAgentBacklogs } from "./ledger-mail.js";
import { forYouReminderConfig } from "./for-you-reminders.js";
import { fleetCheckinConfig } from "./fleet-checkin.js";
import { type UpkeepKnowledgeStore } from "./wiki-upkeep.js";
type Row = Record<string, any>;
const HOUR = 3600;
const has = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const rows = (db: DB, table: string, sql: string): Row[] => has(db, table) ? db.prepare(sql).all() as Row[] : [];
const parse = (s: string | null) => { try {
    return s ? JSON.parse(s) : null;
}
catch {
    return null;
} };
const age = (at: string | number | null, now: number) => {
    const ms = typeof at === "number" ? at : at ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? Math.max(0, Math.floor((now - ms) / 1000)) : null;
};
export function ledgerInventory(db: DB, cfg: Partial<EarmarkConfig> = {}, now = Date.now()) {
    const jobs: (Row & {
        age_seconds: number | null;
    })[] = rows(db, "device_jobs", `SELECT id,name,machine,owner,enabled,kind,schedule_json,created_at,updated_at FROM device_jobs ORDER BY machine,id`)
        .map(({ schedule_json, ...r }) => ({ ...r, schedule: scheduleView(parse(schedule_json)), age_seconds: age(r.created_at, now) }));
    const queues = ["launches", "kills", "device_tasks"].flatMap(table => rows(db, table, `SELECT id,machine,requested_by owner,status,created_at,claimed_at FROM ${table} WHERE status IN ('pending','claimed'${table === "device_tasks" ? ",'running'" : ""}) ORDER BY id`)
        .map(r => ({ ...r, source: table, age_seconds: age(r.created_at, now),
        claim_age_seconds: r.status === "pending" ? null : age(r.claimed_at ?? r.created_at, now),
        claim_age_basis: r.status === "pending" ? null : r.claimed_at ? "claimed_at" : "created_at_fallback" })));
    const wakes = rows(db, "wake_requests", `SELECT id,machine,from_handle owner,to_handle recipient,status,created_at FROM wake_requests WHERE status='pending' ORDER BY id`)
        .map(r => ({ ...r, source: "wake_requests", age_seconds: age(r.created_at, now) }));
    for (const r of rows(db, "runtime_wakes", `SELECT w.wake_id id,w.machine,a.handle owner,a.handle recipient,w.status,w.started_at created_at
    FROM runtime_wakes w LEFT JOIN ledger_agents a ON a.machine=w.machine AND a.session_uuid=w.session_uuid AND a.harness=w.harness
    WHERE w.status IN ('pending','unconfirmed') AND w.ended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM wake_requests q WHERE q.machine=w.machine AND q.wake_id=w.wake_id AND q.status='pending')
    ORDER BY w.machine,w.wake_id`))
        wakes.push({ ...r, source: "runtime_wakes", age_seconds: age(r.created_at, now) });
    const heartbeatRow = db.prepare("SELECT v FROM meta WHERE k='runtime:heartbeat'").get() as {
        v: string;
    } | undefined;
    const heartbeat = { enabled: true, idle_minutes: 20, urgent_minutes: 5, ...parse(heartbeatRow?.v ?? null) };
    const sources: Row[] = [{ source: "unread-mail-heartbeat", owner: "platform", machine: null,
            enabled: heartbeat.enabled === true, idle_minutes: heartbeat.idle_minutes, urgent_minutes: heartbeat.urgent_minutes,
            age_seconds: null, age_basis: "configuration_has_no_timestamp" },
        { source: "addressed-message-wakes", owner: "platform", machine: null, enabled: true, age_seconds: null }];
    for (const machine of rows(db, "machines", "SELECT name,last_seen FROM machines ORDER BY name"))
        sources.push({ source: "collector-liveness-heartbeat", owner: "platform", machine: machine.name, enabled: null,
            every_seconds: 300, observed_at: machine.last_seen, age_seconds: age(machine.last_seen, now),
            age_basis: "last_ingest_not_proof_of_heartbeat" });
    for (const inventory of rows(db, "tmux_inventory", "SELECT machine,panes_json,updated_at FROM tmux_inventory ORDER BY machine")) {
        const panes = parse(inventory.panes_json);
        if (!Array.isArray(panes))
            continue;
        for (const p of panes) {
            if (!p || p.dead || !p.heartbeat || typeof p.session_uuid !== "string")
                continue;
            const agent = db.prepare(`SELECT handle FROM ledger_agents WHERE machine=? AND session_uuid=? AND harness=?
        AND COALESCE(external,0)=0`).get(inventory.machine, p.session_uuid, p.harness) as Row | undefined;
            if (has(db, "incognito_chats") && db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND session_uuid=?").get(inventory.machine, p.session_uuid))
                continue;
            if (db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(inventory.machine, p.session_uuid))
                continue;
            sources.push({ source: "pane-heartbeat", owner: agent?.handle ?? null, machine: inventory.machine,
                session_uuid: p.session_uuid, enabled: heartbeat.enabled === true, observed_at: inventory.updated_at,
                age_seconds: age(inventory.updated_at, now) });
        }
    }
    const checkin = fleetCheckinConfig(cfg.fleetCheckin);
    const recurring = (source: string, enabled: boolean, owner: string | null, cadence: Row) => sources.push({ source, enabled,
        owner, machine: cfg.machineName ?? null, age_seconds: null, age_basis: "configuration_has_no_timestamp", ...cadence });
    recurring("fleet-checkin", checkin.enabled, checkin.sender, { every_minutes: checkin.everyMinutes });
    recurring("idle-leads", checkin.enabled && checkin.idleLeads.enabled, checkin.sender, { every_minutes: checkin.idleLeads.everyMinutes, dry_run: checkin.idleLeads.dryRun });
    recurring("delegation-review-reminder", true, "platform", { poll_seconds: 60, after_minutes: 15 });
    const reminders = forYouReminderConfig(cfg.forYouReminders);
    recurring("for-you-reminder", reminders.mode !== "off", "platform", { mode: reminders.mode, poll_seconds: 60, after_seconds: reminders.afterMs / 1000 });
    const profile = rows(db, "resident_profile", "SELECT handle,machine,enabled FROM resident_profile LIMIT 1")[0];
    for (const [source, poll_seconds] of [["resident-dispatch", 2], ["resident-recovery", 5]] as const)
        sources.push({ source, owner: profile?.handle ?? null, machine: profile?.machine ?? cfg.machineName ?? null,
            enabled: profile?.enabled === 1, poll_seconds, age_seconds: null, age_basis: "configuration_has_no_timestamp" });
    recurring("resident-watchdog", cfg.subscriptionWatchdog?.enabled === true, "resident-health-guard", { poll_seconds: 60 });
    recurring("resident-doctor", cfg.residentDoctor?.enabled === true, "platform", { poll_seconds: 60 });
    recurring("context-compact", (cfg as Row).contextCompact?.enabled === true, "platform", { poll_seconds: 120 });
    
    recurring("daily-wiki-upkeep", cfg.wikiUpkeep !== false, "wiki-upkeep", { calendar: "daily", poll_seconds: 600 });
    recurring("daily-loose-ends", cfg.looseEnds?.enabled === true, "loose-ends", { calendar: "daily", poll_seconds: 600 });
    recurring("device-checks", Number(cfg.deviceChecks?.intervalMinutes) > 0, "platform", { every_minutes: cfg.deviceChecks?.intervalMinutes ?? 0 });
    const autonomy = rows(db, "autonomy_jobs", `SELECT r.job_id id,r.enabled,r.schedule_json,r.owner_user_id owner,r.created_at,m.name machine
    FROM autonomy_jobs j JOIN autonomy_job_revisions r ON r.job_id=j.job_id AND r.revision=j.current_revision
    JOIN machines m ON m.id=r.machine_id ORDER BY r.job_id`)
        .map(({ schedule_json, ...r }) => ({ ...r, source: "autonomy-job", schedule: scheduleView(parse(schedule_json)), age_seconds: age(r.created_at, now) }));
    return { generated_at: new Date(now).toISOString(), jobs, recurring_sources: [...sources, ...autonomy], queues, pending_wakes: wakes,
        stale_claims: queues.filter(r => r.claim_age_seconds !== null && r.claim_age_seconds > HOUR) };
}
function scheduleView(s: any) {
    if (!s || typeof s !== "object")
        return null;
    if (s.kind === "interval")
        return { kind: s.kind, seconds: s.seconds, anchor: s.anchor };
    if (s.kind === "daily")
        return { kind: s.kind, timeZone: s.timeZone, hour: s.hour, minute: s.minute };
    if (s.kind === "once")
        return { kind: s.kind, at: s.at };
    return null;
}
export function mountInventory(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, config: () => Partial<EarmarkConfig> = () => ({}), ownDevices: () => string[] = () => []) {
    app.get("/api/v1/ledger/inventory", c => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "Authentication required." }, 401);
        if (caller.machine && !ownDevices().includes(caller.machine))
            return c.json({ error: "Owner's device required." }, 403);
        return c.json(ledgerInventory(db, config()));
    });
}
export async function selectLooseEnds(db: DB, cfg: Partial<EarmarkConfig> = {}, now = Date.now()) {
    const inventory = ledgerInventory(db, cfg, now);
    const failingJobs = inventory.jobs.flatMap(job => {
        const last = db.prepare(`SELECT id,status,created_at FROM device_tasks WHERE job_id=?
      AND status NOT IN ('pending','claimed','running') ORDER BY id DESC LIMIT 3`).all(job.id) as Row[];
        return last.length === 3 && last.every(r => ["failed", "lost"].includes(r.status))
            ? [{ id: job.id, machine: job.machine, owner: job.owner, run_ids: last.map(r => r.id), age_seconds: age(last[0].created_at, now) }] : [];
    });
    const cards = rows(db, "for_you_questions", "SELECT id,asker owner,machine,created_at FROM for_you_questions WHERE state='open' ORDER BY id")
        .map(r => ({ ...r, age_seconds: age(r.created_at, now) })).filter(r => r.age_seconds !== null && r.age_seconds > 48 * HOUR);
    const unread = [];
    for (const row of scanUnreadAgentBacklogs(db, now)) {
        if (row && row.age_seconds > 24 * HOUR)
            unread.push(row);
        await setImmediate();
    }
    return { generated_at: inventory.generated_at, stale_claims: inventory.stale_claims,
        pending_wakes: inventory.pending_wakes.filter(r => r.age_seconds !== null && r.age_seconds > 6 * HOUR),
        failing_jobs: failingJobs, open_cards: cards, unread_agents: unread };
}
const label = (v: unknown) => {
    const s = String(v ?? "unknown");
    return s.replace(/[\r\n\t]/g, " ").replace(/[\\`*_[\]<>|]/g, "\\$&");
};
export function composeLooseEnds(day: string, report: Awaited<ReturnType<typeof selectLooseEnds>>): string {
    const lines = [`# Loose ends — ${day}`, "", `Snapshot: ${report.generated_at}. Ages are seconds at the snapshot.`,
        "Recorded ownership is attribution, not verified agent identity. No actions or notifications were sent.", ""];
    const sections: [
        string,
        Row[],
        (r: Row) => string
    ][] = [
        ["Claims older than 1 hour", report.stale_claims, r => `${r.source} #${r.id}; owner ${r.owner ?? "unknown"}; machine ${r.machine}; claim age ${r.claim_age_seconds}; basis ${r.claim_age_basis}`],
        ["Pending wakes older than 6 hours", report.pending_wakes, r => `[${r.source}] wake #${r.id}; owner ${r.owner}; recipient ${r.recipient}; machine ${r.machine}; age ${r.age_seconds}`],
        ["Jobs failing 3 times consecutively", report.failing_jobs, r => `job ${r.id}; owner ${r.owner}; machine ${r.machine}; runs ${r.run_ids.join(", ")}; age ${r.age_seconds}`],
        ["Open For you cards older than 48 hours", report.open_cards, r => `card #${r.id}; owner ${r.owner}; machine ${r.machine}; age ${r.age_seconds}`],
        ["Agents with unread backlog older than 24 hours", report.unread_agents, r => `${r.owner}; machine ${r.machine ?? "unknown"}; count ${r.count}; oldest ${r.oldest_at}; age ${r.age_seconds}`],
    ];
    for (const [heading, entries, render] of sections)
        lines.push(`## ${heading}`, "", ...(entries.length ? entries.map(r => `- ${label(render(r))}`) : ["None."]), "");
    lines.push("Unread means no inbox consumption/ACK receipt. Legacy delivery does not prove a model read the message.", "");
    return lines.join("\n");
}
export async function runLooseEndsPass(deps: {
    db: DB;
    store: UpkeepKnowledgeStore;
    config: Partial<EarmarkConfig>;
    now?: number;
    timeZone?: string;
}) {
    if (deps.config.role !== "hub" || deps.config.looseEnds?.enabled !== true)
        return { reason: "disabled" };
    const now = deps.now ?? Date.now(), timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    const path = `Shared/Operations/Loose ends/${day}.md`;
    if (await deps.store.read(path))
        return { reason: "exists", path };
    const report = await selectLooseEnds(deps.db, deps.config, now);
    try {
        await deps.store.save(path, composeLooseEnds(day, report), null, `Daily loose ends for ${day}`);
    }
    catch (e) {
        if ((e as {
            status?: number;
        }).status === 409)
            return { reason: "conflict", path };
        throw e;
    }
    return { reason: "written", path };
}
