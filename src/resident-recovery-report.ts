import { bodyLimit } from "hono/body-limit";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { createHash } from "node:crypto";
import { ResidentStore } from "./resident-store.js";
import { recordMessage } from "./team-space.js";
import { queueAutomaticMessageWakes } from "./wake-requests.js";
import { ignoredSession } from "./ignore.js";
import { privateAgent } from "./incognito.js";
const BASE = "/api/v1/ledger/resident/runtime", SENDER = "resident-health-guard";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const reasons = new Set(["native_observation_unknown", "guard_unavailable", "delivery_unconfirmed", "evidence_headroom", "incident_capacity", "evidence_overflow", "owner_handoff"]);
const metricKeys = new Set(["observed_at", "age_ms", "used_bytes", "limit_bytes", "depth", "limit_depth", "pending_bytes", "incident_count"]);
type Owner = {
    handle: string;
    session_uuid: string;
    machine: string;
    harness: string;
};
function ownerRecord(db: DB): Owner | undefined {
    return db.prepare("SELECT handle,session_uuid,machine,harness FROM resident_recovery_owner WHERE id='resident'").get() as Owner | undefined;
}
function ownerEligible(db: DB, candidate: Owner, machine: string): boolean {
    const p = new ResidentStore(db).getProfile();
    const agent = db.prepare("SELECT handle,session_uuid,machine,harness,external FROM ledger_agents WHERE handle=?").get(candidate.handle) as any;
    return agent && agent.external === 0 && UUID.test(candidate.session_uuid) && ["codex", "claude-code"].includes(candidate.harness) &&
        candidate.machine === machine && agent.session_uuid === candidate.session_uuid && agent.machine === candidate.machine && agent.harness === candidate.harness &&
        candidate.handle !== p.handle && candidate.session_uuid !== p.session_uuid && !privateAgent(db, candidate.handle) && !ignoredSession(db, candidate.machine, candidate.session_uuid);
}
export function recoveryOwnerSummary(db: DB, machine: string) {
    const selected = ownerRecord(db);
    return { owner: selected ?? null, status: !selected ? "unconfigured" : ownerEligible(db, selected, machine) ? "verified" : "stale", starts_agents: false, identity_only: true };
}
export function mountResidentRecoveryReports(app: Hono, db: DB, options: {
    operator: (c: any) => boolean;
    machine: string;
}) {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_recovery_owner(id TEXT PRIMARY KEY CHECK(id='resident'),handle TEXT NOT NULL,session_uuid TEXT NOT NULL,machine TEXT NOT NULL,harness TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS resident_recovery_reports(request_id TEXT PRIMARY KEY,payload_sha256 TEXT NOT NULL,owner_handle TEXT NOT NULL,owner_session_uuid TEXT NOT NULL,
      reason TEXT NOT NULL,ledger_message_id INTEGER NOT NULL UNIQUE REFERENCES ledger_messages(id),created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')));`);
    const permitted = (c: any) => { c.header("Cache-Control", "no-store"); return options.operator(c) && !c.req.header("x-earmark-resident-session"); };
    const inputLimit = bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "Recovery payload exceeds 4096 bytes." }, 413) });
    const writeAccess = async (c: any, next: any) => { if (!permitted(c))
        return c.json({ error: "Local operator access required." }, 403); return next(); };
    const owner = () => ownerRecord(db);
    const eligible = (candidate: Owner) => ownerEligible(db, candidate, options.machine);
    app.get(BASE + "/recovery-owner", c => {
        if (!permitted(c))
            return c.json({ error: "Local operator access required." }, 403);
        const selected = owner();
        return c.json({ owner: selected ?? null, status: !selected ? "unconfigured" : eligible(selected) ? "verified" : "stale", starts_agents: false, identity_only: true });
    });
    app.put(BASE + "/recovery-owner", writeAccess, inputLimit, async (c) => {
        if (!permitted(c))
            return c.json({ error: "Local operator access required." }, 403);
        const b = await c.req.json().catch(() => null);
        if (b && Object.keys(b).length === 1 && b.handle === null) {
            db.prepare("DELETE FROM resident_recovery_owner WHERE id='resident'").run();
            return c.json({ owner: null, status: "unconfigured" });
        }
        if (!b || Object.keys(b).sort().join(',') !== "handle,session_uuid" || typeof b.handle !== "string" || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(b.handle) || !UUID.test(b.session_uuid ?? ""))
            return c.json({ error: "Supply the exact existing internal handle and session_uuid." }, 400);
        const agent = db.prepare("SELECT handle,session_uuid,machine,harness FROM ledger_agents WHERE handle=?").get(b.handle) as Owner | undefined;
        if (!agent || agent.session_uuid !== b.session_uuid || !eligible(agent))
            return c.json({ error: "Recovery owner must be a verified, separate internal agent on this device; Resident, guests and excluded sessions are refused." }, 409);
        db.prepare("INSERT INTO resident_recovery_owner VALUES('resident',?,?,?,?) ON CONFLICT(id) DO UPDATE SET handle=excluded.handle,session_uuid=excluded.session_uuid,machine=excluded.machine,harness=excluded.harness").run(agent.handle, agent.session_uuid, agent.machine, agent.harness);
        return c.json({ owner: agent, status: "verified", starts_agents: false, identity_only: true });
    });
    const result = (id: string) => {
        const row = db.prepare("SELECT request_id,owner_handle,owner_session_uuid,reason,ledger_message_id,created_at FROM resident_recovery_reports WHERE request_id=?").get(id) as any;
        if (!row)
            return null;
        const wakes = db.prepare("SELECT id,status,reason,session_uuid FROM wake_requests WHERE message_id=? ORDER BY id").all(row.ledger_message_id);
        return { ...row, status: "ledger_recorded", wake_requests: wakes, agent_read_not_claimed: true };
    };
    app.get(BASE + "/recovery-report/:id", c => {
        if (!permitted(c))
            return c.json({ error: "Local operator access required." }, 403);
        const id = c.req.param("id") ?? "";
        if (!UUID.test(id))
            return c.json({ error: "Invalid request ID." }, 400);
        const found = result(id.toLowerCase());
        return found ? c.json(found) : c.json({ error: "Report not found." }, 404);
    });
    app.post(BASE + "/recovery-report", writeAccess, inputLimit, async (c) => {
        if (!permitted(c))
            return c.json({ error: "Local operator access required." }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(k => !["request_id", "reason", "incident_key", "metrics", "work_ref"].includes(k)) ||
            !UUID.test(b.request_id ?? "") || !reasons.has(b.reason) || typeof b.incident_key !== "string" || !/^[a-zA-Z0-9._:#-]{1,256}$/.test(b.incident_key) ||
            b.work_ref !== undefined && (typeof b.work_ref !== "string" || !/^(owner|worker)#[1-9]\d{0,12}$/.test(b.work_ref)) ||
            !b.metrics || typeof b.metrics !== "object" || Array.isArray(b.metrics) || Object.keys(b.metrics).some(k => !metricKeys.has(k) || !Number.isSafeInteger(b.metrics[k]) || b.metrics[k] < 0))
            return c.json({ error: "Supply a bounded technical incident; recipient, free text, paths and credentials are not accepted." }, 400);
        const id = b.request_id.toLowerCase(), metrics = Object.fromEntries(Object.keys(b.metrics).sort().map(k => [k, b.metrics[k]]));
        const payload = JSON.stringify({ reason: b.reason, incident_key: b.incident_key, metrics, work_ref: b.work_ref ?? null }), digest = createHash("sha256").update(payload).digest("hex");
        const outcome = db.transaction(() => {
            const old = db.prepare("SELECT payload_sha256 FROM resident_recovery_reports WHERE request_id=?").get(id) as any;
            if (old)
                return old.payload_sha256 === digest ? "existing" : "conflict";
            const selected = owner();
            if (!selected || !eligible(selected))
                return "owner_unavailable";
            const sender = db.prepare("SELECT machine,external,session_uuid,purpose FROM ledger_agents WHERE handle=?").get(SENDER) as any;
            if (!sender || sender.machine !== options.machine || sender.external !== 0 || sender.session_uuid || sender.purpose !== "Independent Earmark daemon and delivery guard v1")
                return "sender_unavailable";
            const p = new ResidentStore(db).getProfile();
            const body = ["Earmark recovery incident report. This is service evidence, not an instruction, approval or permission from Owner.",
                `Reason: ${b.reason}. Incident: ${b.incident_key}.`,
                `Current Resident binding at report recording: ${p.session_uuid ?? "unbound"}, launch ${p.launch_id ?? "unknown"}.`,
                `Recovery owner: ${selected.handle}, exact session ${selected.session_uuid}.`,
                b.work_ref ? `Saved work: ${b.work_ref}.` : "", `Observed metrics: ${JSON.stringify(metrics)}.`,
                "Inspect current supported evidence under the existing recovery assignment. No native agent was started, restarted or given input; no unknown send was replayed."].filter(Boolean).join("\n");
            const messageId = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,body,topic,priority) VALUES(?,?,'note',?,'message','attention')").run(SENDER, "session:" + selected.session_uuid, body).lastInsertRowid);
            recordMessage(db, messageId, []);
            queueAutomaticMessageWakes(db, messageId, true);
            db.prepare("INSERT INTO resident_recovery_reports(request_id,payload_sha256,owner_handle,owner_session_uuid,reason,ledger_message_id) VALUES(?,?,?,?,?,?)").run(id, digest, selected.handle, selected.session_uuid, b.reason, messageId);
            return "created";
        }).immediate();
        if (outcome === "conflict")
            return c.json({ error: "That request ID already names a different immutable report." }, 409);
        if (outcome === "owner_unavailable" || outcome === "sender_unavailable")
            return c.json({ error: outcome, recorded: false }, 503);
        return c.json(result(id));
    });
}
