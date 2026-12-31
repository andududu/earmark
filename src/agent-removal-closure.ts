import type { DB } from './db.js';
type Row = Record<string, any>;
export const REMOVAL_CLOSED_REPORTS = 3, REMOVAL_CLOSED_SPAN_MS = 20000;
export function initRemovalClosure(db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_removal_absence(machine TEXT NOT NULL,harness TEXT NOT NULL,session_uuid TEXT NOT NULL,absent_since INTEGER NOT NULL,last_report INTEGER NOT NULL,reports INTEGER NOT NULL,PRIMARY KEY(machine,harness,session_uuid));
 CREATE TABLE IF NOT EXISTS agent_removal_closure_watch(machine TEXT NOT NULL,harness TEXT NOT NULL,session_uuid TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(machine,harness,session_uuid));`);
}
export function watchRemovalClosure(db: DB, target: {
    machine: string;
    harness: string;
    uuid: string;
}, now = Date.now()) {
    const old = db.prepare('SELECT expires_at FROM agent_removal_closure_watch WHERE machine=? AND harness=? AND session_uuid=?').get(target.machine, target.harness, target.uuid) as Row | undefined;
    db.transaction(() => {
        if (!old || old.expires_at <= now)
            db.prepare('DELETE FROM agent_removal_absence WHERE machine=? AND harness=? AND session_uuid=?').run(target.machine, target.harness, target.uuid);
        db.prepare('INSERT INTO agent_removal_closure_watch VALUES(?,?,?,?) ON CONFLICT(machine,harness,session_uuid)DO UPDATE SET expires_at=excluded.expires_at').run(target.machine, target.harness, target.uuid, now + 15 * 60000);
    })();
}
export function observeRemovalClosure(db: DB, machine: string, panes: Row[], now = Date.now()) {
    try {
        const jobs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_removal_jobs'").get();
        const targets = db.prepare('SELECT harness,session_uuid FROM agent_removal_closure_watch WHERE machine=? AND expires_at>?' + (jobs ? ' UNION SELECT json_extract(target_json,\'$.harness\'),json_extract(target_json,\'$.uuid\') FROM agent_removal_jobs WHERE json_extract(target_json,\'$.machine\')=? AND state IN (\'preparing\',\'verifying\',\'removing\')' : '')).all(...(jobs ? [machine, now, machine] : [machine, now])) as Row[];
        if (!targets.length)
            return;
        const priorRows = db.prepare('SELECT * FROM agent_removal_absence WHERE machine=?').all(machine) as Row[], previousByKey = new Map(priorRows.map(r => [r.harness + ':' + r.session_uuid, r]));
        const writes: (() => void)[] = [];
        for (const t of targets) {
            const previous = previousByKey.get(t.harness + ':' + t.session_uuid);
            if (panes.some(p => p?.session_uuid === t.session_uuid && (!p.harness || p.harness === t.harness) && !p.dead)) {
                writes.push(() => db.prepare('DELETE FROM agent_removal_absence WHERE machine=? AND harness=? AND session_uuid=?').run(machine, t.harness, t.session_uuid));
                continue;
            }
            if (previous && now - previous.last_report < 10000)
                continue;
            const consecutive = previous && now - previous.last_report <= 90000;
            writes.push(() => db.prepare('INSERT INTO agent_removal_absence VALUES(?,?,?,?,?,?) ON CONFLICT(machine,harness,session_uuid)DO UPDATE SET absent_since=excluded.absent_since,last_report=excluded.last_report,reports=excluded.reports').run(machine, t.harness, t.session_uuid, consecutive ? previous.absent_since : now, now, consecutive ? previous.reports + 1 : 1));
        }
        for (let offset = 0; offset < writes.length; offset += 100)
            db.transaction(() => {
                for (const write of writes.slice(offset, offset + 100))
                    write();
            })();
    }
    catch { }
}
