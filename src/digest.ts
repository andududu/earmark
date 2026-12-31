import type { DB } from "./db.js";
import { sameBuild } from "./device-drift.js";
import { VERSION } from "./version.js";
const EV = `WITH ev AS (
  SELECT e.ts, e.cost_usd, a.project_id pid
  FROM events e
  LEFT JOIN assignments a ON a.session_id = e.session_id
)`;
export function currentHarnessWindow(h: {
    ts?: unknown;
    resetsAt?: unknown;
}, now: number): boolean {
    if (typeof h.ts !== "string" || h.ts < new Date(now - 7 * 86400000).toISOString())
        return false;
    const reset = typeof h.resetsAt === "string" ? Date.parse(h.resetsAt) : NaN;
    return !(Number.isFinite(reset) && reset <= now);
}
export function composeDigest(db: DB): string {
    const lines: string[] = [];
    const day = new Date().toISOString().slice(0, 10);
    const spend = db
        .prepare(`${EV} SELECT COALESCE(p.name,'Unassigned') name, SUM(ev.cost_usd) c
       FROM ev LEFT JOIN projects p ON p.id = ev.pid
       WHERE ev.ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')
       GROUP BY name HAVING c > 0.01 ORDER BY c DESC`)
        .all() as Array<{
        name: string;
        c: number;
    }>;
    const total = spend.reduce((s, r) => s + r.c, 0);
    lines.push(`earmark digest ${day} — $${total.toFixed(2)} API-equivalent in 24h`);
    for (const r of spend.slice(0, 6))
        lines.push(`  ${r.name}: $${r.c.toFixed(2)}`);
    if (spend.length > 6)
        lines.push(`  (+${spend.length - 6} smaller)`);
    const daily = db
        .prepare(`SELECT substr(ts,1,10) d, SUM(cost_usd) c FROM events
       WHERE ts >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') GROUP BY d ORDER BY c`)
        .all() as Array<{
        d: string;
        c: number;
    }>;
    if (daily.length >= 7) {
        const median = daily[Math.floor(daily.length / 2)].c;
        if (median > 0 && total > 2.5 * median && total > 20) {
            lines.push(`⚠ spend anomaly: 24h total is ${(total / median).toFixed(1)}x the 30d median ($${median.toFixed(2)})`);
        }
    }
    const attention: string[] = [];
    const n = (sql: string) => (db.prepare(sql).get() as {
        n: number;
    }).n;
    const unassigned = n("SELECT COUNT(*) n FROM sessions s LEFT JOIN assignments a ON a.session_id = s.id WHERE a.session_id IS NULL AND s.last_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')");
    if (unassigned > 0)
        attention.push(`${unassigned} recent session(s) unassigned`);
    const lowConf = n("SELECT COUNT(*) n FROM assignments WHERE source='llm' AND confidence < 0.7 AND classified_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')");
    if (lowConf > 0)
        attention.push(`${lowConf} low-confidence AI assignment(s) worth a glance`);
    const multiTopic = n("SELECT COUNT(DISTINCT session_id) n FROM session_tags WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')");
    if (multiTopic > 0)
        attention.push(`${multiTopic} session(s) tagged as touching multiple projects (money stayed with the primary)`);
    const newProjects = db
        .prepare("SELECT name FROM projects WHERE auto=1 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')")
        .all() as Array<{
        name: string;
    }>;
    if (newProjects.length)
        attention.push(`AI created project(s): ${newProjects.map((p) => p.name).join(", ")} — rename/merge if wrong`);
    const staleMachines = (db
        .prepare("SELECT name, agent_version, COALESCE(last_seen < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'), 0) old FROM machines")
        .all() as Array<{
        name: string;
        agent_version: string | null;
        old: number;
    }>)
        .filter((m) => m.old || !sameBuild(m.agent_version, VERSION));
    if (staleMachines.length)
        attention.push(`machine(s) offline or on a stale build: ${staleMachines.map((m) => m.name).join(", ")}`);
    const windows = (db.prepare("SELECT v FROM meta WHERE k LIKE 'harness_state:%'").all() as Array<{
        v: string;
    }>)
        .map((r) => JSON.parse(r.v))
        .filter((h) => typeof h.usedPercent === "number" && h.usedPercent >= 75 && currentHarnessWindow(h, Date.now()));
    for (const w of windows)
        attention.push(`${w.harness} subscription window at ${Math.round(w.usedPercent)}%`);
    if (attention.length) {
        lines.push("needs attention:");
        for (const a of attention)
            lines.push(`  • ${a}`);
    }
    else {
        lines.push("nothing needs attention.");
    }
    lines.push(`dashboard: Sessions → 'unassigned' / Projects tab. (hub ${VERSION})`);
    return lines.join("\n");
}
export function postDigest(db: DB, body: string): {
    to: string;
} {
    db.prepare(`INSERT INTO ledger_agents (handle, machine, harness, purpose, last_seen)
     VALUES ('earmark', NULL, NULL, 'attribution hub — posts daily digests', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(handle) DO UPDATE SET last_seen=excluded.last_seen`).run();
    const cos = db
        .prepare("SELECT handle FROM ledger_agents WHERE handle != 'earmark' AND purpose LIKE '%chief%' ORDER BY last_seen DESC LIMIT 1")
        .get() as {
        handle: string;
    } | undefined;
    const to = cos?.handle ?? "all";
    db.prepare("INSERT INTO ledger_messages (from_handle, to_addr, kind, body) VALUES ('earmark', ?, 'note', ?)").run(to, body);
    return { to };
}
