import type { DB } from "./db.js";
export type KnowledgeOperation = "read" | "write" | "write_noop" | "list" | "search" | "ask" | "spaces" | "history" | "activity" | "asset" | "export" | "guide";
export function knowledgeUsage(db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_usage_daily (
    day TEXT NOT NULL, machine TEXT NOT NULL, actor TEXT NOT NULL,
    attribution TEXT NOT NULL, operation TEXT NOT NULL, page TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0, first_at TEXT NOT NULL, last_at TEXT NOT NULL,
    PRIMARY KEY(day,machine,actor,attribution,operation,page)
  );`);
    const started = "knowledge_usage_started_at";
    db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES (?,?)").run(started, new Date().toISOString());
    const save = db.prepare(`INSERT INTO knowledge_usage_daily(day,machine,actor,attribution,operation,page,requests,first_at,last_at)
    VALUES (?,?,?,?,?,?,1,?,?) ON CONFLICT(day,machine,actor,attribution,operation,page)
    DO UPDATE SET requests=requests+1,last_at=excluded.last_at`);
    const prune = () => db.prepare("DELETE FROM knowledge_usage_daily WHERE day < date('now','-89 days')").run();
    prune();
    let prunedDay = "";
    return {
        record(machine: string | null, handle: string | undefined, operation: KnowledgeOperation, page = "") {
            const now = new Date().toISOString(), day = now.slice(0, 10);
            const agent = machine && handle && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(handle)
                ? db.prepare("SELECT handle FROM ledger_agents WHERE handle=? AND machine=?").get(handle, machine) as {
                    handle: string;
                } | undefined : undefined;
            const actor = machine ? agent?.handle ?? "unattributed" : "dashboard";
            const attribution = machine ? agent ? "registered_handle_claim" : "machine_only" : "dashboard_auth";
            save.run(day, machine ?? "", actor, attribution, operation, page, now, now);
            if (prunedDay !== day) {
                prune();
                prunedDay = day;
            }
        },
        report(days: number) {
            prune();
            const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
            const where = "FROM knowledge_usage_daily WHERE day>=?";
            return {
                tracking_started_at: (db.prepare("SELECT v FROM meta WHERE k=?").get(started) as {
                    v: string;
                }).v,
                since, days, retention_days: 90,
                meaning: "Successful API operations only, not proof of reading comprehension. Shared machine credentials do not authenticate individual agents. Dashboard authentication may include automation. Direct Git/filesystem access is not measured.",
                operations: db.prepare(`SELECT operation,SUM(requests) requests,COUNT(DISTINCT NULLIF(page,'')) distinct_pages ${where} GROUP BY operation`).all(since),
                actors: db.prepare(`SELECT machine,actor,attribution,operation,SUM(requests) requests,COUNT(DISTINCT NULLIF(page,'')) distinct_pages,COUNT(DISTINCT day) active_days,MAX(last_at) last_at ${where} GROUP BY machine,actor,attribution,operation ORDER BY requests DESC`).all(since),
                pages: db.prepare(`SELECT page,SUM(CASE WHEN operation='read' THEN requests ELSE 0 END) reads,SUM(CASE WHEN operation='write' THEN requests ELSE 0 END) writes,COUNT(DISTINCT CASE WHEN operation='read' THEN day END) read_days,MAX(last_at) last_at ${where} AND page!='' GROUP BY page ORDER BY reads DESC,writes DESC LIMIT 200`).all(since),
            };
        },
    };
}
