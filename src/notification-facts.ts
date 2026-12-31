import type { Hono } from "hono";
import type { DB } from "./db.js";
export function mountNotificationFacts(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, ownDevices: () => string[]) {
    app.get("/api/v1/ledger/notification-facts", c => {
        const who = auth(c), devices = ownDevices();
        if (!who.ok)
            return c.json({ error: "Authentication required." }, 401);
        if (who.machine && !devices.includes(who.machine))
            return c.json({ error: "Own devices only." }, 403);
        const since = c.req.query("since"), after = Number(c.req.query("after") || 0);
        if (!since || !Number.isFinite(Date.parse(since)) || !Number.isSafeInteger(after) || after < 0)
            return c.json({ error: "Choose an ISO since timestamp and a nonnegative after id." }, 400);
        c.header("Cache-Control", "private, no-store");
        const kind = c.req.query("kind") || "accepted";
        if (!["accepted", "jobs"].includes(kind))
            return c.json({ error: "Choose accepted or jobs." }, 400);
        if (!devices.length)
            return c.json({ [kind]: [], next_after: null });
        const marks = devices.map(() => "?").join(",");
        if (kind === "jobs") {
            const jobs = db.prepare(`SELECT t.id,t.machine,t.job_id,t.status,t.created_at,t.finished_at,
          COALESCE(j.name,'Removed job') name
        FROM device_tasks t JOIN device_jobs j ON j.id=t.job_id
        WHERE t.kind='job' AND t.finished_at>=? AND t.id>?
          AND t.machine IN (${marks}) ORDER BY t.id LIMIT 101`)
                .all(new Date(since).toISOString(), after, ...devices) as Array<{
                id: number;
            }>;
            return c.json({ jobs: jobs.slice(0, 100), next_after: jobs.length > 100 ? jobs[99].id : null });
        }
        const rows = db.prepare(`SELECT o.id,o.revision,o.reviewed_at,o.result_message_id,
        COALESCE(p.display_name,p.handle) parent_name,COALESCE(ch.display_name,ch.handle) child_name
      FROM delegation_obligations o
      JOIN ledger_agents p ON p.handle=o.parent_handle
      JOIN ledger_agents ch ON ch.handle=o.child_handle
      WHERE o.review_disposition='accepted' AND o.reviewed_at>=? AND o.id>?
        AND p.external=0 AND ch.external=0
        AND p.machine IN (${marks}) AND ch.machine IN (${marks})
      ORDER BY o.id LIMIT 101`).all(new Date(since).toISOString(), after, ...devices, ...devices) as Array<{
            id: number;
            revision: number;
            reviewed_at: string;
            result_message_id: number;
            parent_name: string;
            child_name: string;
        }>;
        return c.json({ accepted: rows.slice(0, 100), next_after: rows.length > 100 ? rows[99].id : null });
    });
}
