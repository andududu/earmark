import type { DB } from "./db.js";
import { finishedRecipient } from "./no-session.js";
type Binding = {
    machine: string;
    harness: string;
    session_uuid: string;
};
export type ClosureEvidence = {
    definitive: boolean;
    reportAt: number | null;
};
export function sessionClosureEvidence(db: DB, target: Binding, now = Date.now()): ClosureEvidence | null {
    const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (db.prepare(`SELECT 1 FROM launches WHERE machine=? AND harness=? AND status IN ('pending','claimed')
    AND (lower(resume_uuid)=lower(?) OR resume_session_id IN (SELECT s.id FROM sessions s JOIN machines m ON m.id=s.machine_id
      WHERE m.name=? AND s.harness=? AND lower(s.session_uuid)=lower(?))) LIMIT 1`)
        .get(target.machine, target.harness, target.session_uuid, target.machine, target.harness, target.session_uuid))
        return null;
    if (has("model_switches") && db.prepare(`SELECT 1 FROM model_switches WHERE machine=? AND harness=? AND lower(session_uuid)=lower(?)
    AND status IN ('queued','stopping','reviving','launched') LIMIT 1`).get(target.machine, target.harness, target.session_uuid))
        return null;
    const saved = db.prepare(`SELECT s.last_at,s.tmux_target FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND s.harness=? AND lower(s.session_uuid)=lower(?) ORDER BY s.last_at DESC LIMIT 1`)
        .get(target.machine, target.harness, target.session_uuid) as {
        last_at: string;
        tmux_target: string | null;
    } | undefined;
    const inventory = db.prepare("SELECT updated_at,panes_json FROM tmux_inventory WHERE machine=?").get(target.machine) as {
        updated_at: string;
        panes_json: string;
    } | undefined;
    const reportAt = inventory ? Date.parse(inventory.updated_at) : NaN;
    let panes: any;
    try {
        panes = inventory ? JSON.parse(inventory.panes_json) : null;
    }
    catch {
        panes = null;
    }
    const fresh = Number.isFinite(reportAt) && reportAt >= now - 90000 && reportAt <= now + 30000 && Array.isArray(panes);
    if (fresh && panes.some((p: any) => p && p.dead !== true && p.harness === target.harness &&
        typeof p.session_uuid === "string" && p.session_uuid.toLowerCase() === target.session_uuid.toLowerCase()))
        return null;
    if (finishedRecipient(db, target))
        return { definitive: true, reportAt: fresh ? reportAt : null };
    if (!saved?.tmux_target || !fresh || reportAt < Date.parse(saved.last_at))
        return null;
    return { definitive: false, reportAt };
}
export function sessionClosed(db: DB, target: Binding, now = Date.now()): boolean {
    return sessionClosureEvidence(db, target, now) !== null;
}
