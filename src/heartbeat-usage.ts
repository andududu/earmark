import type { DB } from "./db.js";
import { WAKE_STATES, type Wake } from "./heartbeat-tracker.js";
import { UUID } from "./tmux-runtime.js";
import { WAKE_HARNESSES } from "./wake-requests.js";
export function validWakeReports(value: unknown): value is Wake[] {
    const timestamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
    return Array.isArray(value) && value.length <= 500 && value.every((w) => w && typeof w.wake_id === "string" && UUID.test(w.wake_id) &&
        typeof w.pane_id === "string" && /^%\d+$/.test(w.pane_id) && typeof w.session_uuid === "string" && UUID.test(w.session_uuid) &&
        WAKE_HARNESSES.includes(w.harness) && ["ordinary", "urgent"].includes(w.urgency) && WAKE_STATES.includes(w.status) &&
        (w.launch_id === null || (Number.isSafeInteger(w.launch_id) && w.launch_id > 0)) && Number.isSafeInteger(w.message_id) && w.message_id > 0 &&
        timestamp(w.started_at) && timestamp(w.updated_at) && Date.parse(w.updated_at) >= Date.parse(w.started_at) &&
        [w.submitted_at, w.ended_at, w.observed_until].every((v) => v === null || (timestamp(v) && Date.parse(v) >= Date.parse(w.started_at) && Date.parse(v) <= Date.parse(w.updated_at))) &&
        (!w.ended_at || (w.submitted_at && Date.parse(w.ended_at) >= Date.parse(w.submitted_at))) &&
        (!w.observed_until || (w.submitted_at && Date.parse(w.observed_until) >= Date.parse(w.submitted_at))) &&
        (!["running", "completed", "interrupted"].includes(w.status) || w.submitted_at) &&
        (!["completed", "interrupted"].includes(w.status) || w.ended_at));
}
export function storeWakeReports(db: DB, machine: string, wakes: Wake[]): string[] {
    const insert = db.prepare(`INSERT INTO runtime_wakes(machine,wake_id,pane_id,session_uuid,harness,launch_id,message_id,urgency,
    started_at,submitted_at,ended_at,observed_until,status,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(machine,wake_id) DO UPDATE SET
    submitted_at=COALESCE(runtime_wakes.submitted_at,excluded.submitted_at),ended_at=excluded.ended_at,
    observed_until=excluded.observed_until,status=excluded.status,updated_at=excluded.updated_at
    WHERE runtime_wakes.updated_at < excluded.updated_at AND runtime_wakes.status IN ('pending','running')
      AND (excluded.status!='pending' OR runtime_wakes.status='pending')
      AND runtime_wakes.session_uuid=excluded.session_uuid AND runtime_wakes.harness=excluded.harness
      AND runtime_wakes.started_at=excluded.started_at AND runtime_wakes.pane_id=excluded.pane_id`);
    const iso = (v: string | null) => v ? new Date(v).toISOString() : null;
    for (const w of wakes) {
        if (db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(machine, w.session_uuid))
            continue;
        insert.run(machine, w.wake_id, w.pane_id, w.session_uuid, w.harness, w.launch_id, w.message_id, w.urgency, iso(w.started_at), iso(w.submitted_at), iso(w.ended_at), iso(w.observed_until), w.status, iso(w.updated_at));
    }
    db.prepare("DELETE FROM runtime_wakes WHERE started_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')").run();
    db.prepare("DELETE FROM runtime_wakes WHERE machine=? AND wake_id NOT IN (SELECT wake_id FROM runtime_wakes WHERE machine=? ORDER BY started_at DESC LIMIT 1000)").run(machine, machine);
    return wakes.map((w) => w.wake_id);
}
export function heartbeatUsage(db: DB, machine?: string, limit = 50) {
    const wakes = db.prepare(`SELECT w.*,a.display_name FROM runtime_wakes w LEFT JOIN ledger_agents a
    ON a.machine=w.machine AND a.session_uuid=w.session_uuid AND (a.harness=w.harness OR a.harness IS NULL)
    WHERE w.started_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') ${machine ? "AND w.machine=?" : ""}
    ORDER BY w.started_at DESC LIMIT ?`).all(...(machine ? [machine] : []), Math.max(1, Math.min(200, limit))) as (Wake & {
        machine: string;
    })[];
    const usage = db.prepare(`SELECT COUNT(*) records,GROUP_CONCAT(DISTINCT e.model) models,
    SUM(MAX(e.input_tokens-e.cached_input_tokens,0)+e.cache_w5m_tokens+e.cache_w1h_tokens) fresh_input,
    SUM(e.cached_input_tokens+e.cache_read_tokens) cached_input,
    SUM(e.cache_w5m_tokens+e.cache_w1h_tokens) cache_write,SUM(e.output_tokens) output,
    SUM(e.reasoning_tokens) reasoning,SUM(e.cost_usd) cost_usd
    FROM events e JOIN machines m ON m.id=e.machine_id
    WHERE m.name=? AND e.session_id=CAST(m.id AS TEXT)||':'||?||':'||? AND e.harness=? AND e.sidechain=0
      AND e.ts>=? AND (e.ts<? OR (?!='interrupted' AND e.ts=?))`);
    return wakes.map((w) => {
        const end = w.ended_at ?? w.observed_until;
        const values = w.submitted_at && end ? usage.get(w.machine, w.harness, w.session_uuid, w.harness, w.submitted_at, end, w.status, end) as {
            records: number;
        } : null;
        return { ...w, usage: values?.records ? values : null };
    });
}
