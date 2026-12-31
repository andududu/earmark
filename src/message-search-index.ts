import type { DB } from "./db.js";
import type { HubPerformance } from "./hub-performance.js";
export const MESSAGE_SEARCH_INDEX = "ledger_messages_fts";
const STATE = "ledger_messages_fts_backfill";
const ready = new WeakMap<DB, boolean>();
type State = {
    target: number;
    built: number;
};
const readState = (db: DB): State | null => {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(STATE) as {
        v: string;
    } | undefined;
    try {
        const s = row ? JSON.parse(row.v) : null;
        return s && Number.isSafeInteger(s.target) && Number.isSafeInteger(s.built) ? s : null;
    }
    catch {
        return null;
    }
};
const writeState = (db: DB, state: State) => db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(STATE, JSON.stringify(state));
const TRIGGERS = ["ledger_messages_fts_insert", "ledger_messages_fts_delete", "ledger_messages_fts_update"];
const PARTS = [MESSAGE_SEARCH_INDEX, ...TRIGGERS];
const presentParts = (db: DB) => (db.prepare(`SELECT name FROM sqlite_master WHERE name IN (${PARTS.map(() => "?").join(",")})`)
    .all(...PARTS) as {
    name: string;
}[]).map(r => r.name);
export function initMessageSearchIndex(db: DB): boolean {
    try {
        db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
        db.transaction(() => {
            const present = presentParts(db);
            const exists = present.includes(MESSAGE_SEARCH_INDEX);
            const rebuild = exists && (present.length !== PARTS.length || !readState(db));
            if (rebuild) {
                for (const name of TRIGGERS)
                    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
                db.exec(`DROP TABLE ${MESSAGE_SEARCH_INDEX}`);
            }
            db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${MESSAGE_SEARCH_INDEX}
          USING fts5(body, content='', contentless_delete=1, tokenize='trigram case_sensitive 0');
        CREATE TRIGGER IF NOT EXISTS ledger_messages_fts_insert AFTER INSERT ON ledger_messages BEGIN
          INSERT INTO ${MESSAGE_SEARCH_INDEX}(rowid, body) VALUES (new.id, replace(new.body, char(0), ' '));
        END;
        CREATE TRIGGER IF NOT EXISTS ledger_messages_fts_delete AFTER DELETE ON ledger_messages BEGIN
          DELETE FROM ${MESSAGE_SEARCH_INDEX} WHERE rowid = old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS ledger_messages_fts_update AFTER UPDATE OF id, body ON ledger_messages BEGIN
          DELETE FROM ${MESSAGE_SEARCH_INDEX} WHERE rowid = old.id;
          INSERT INTO ${MESSAGE_SEARCH_INDEX}(rowid, body) VALUES (new.id, replace(new.body, char(0), ' '));
        END;`);
            if (!exists || rebuild) {
                ready.delete(db);
                const target = (db.prepare("SELECT COALESCE(MAX(id),0) n FROM ledger_messages").get() as {
                    n: number;
                }).n;
                writeState(db, { target, built: 0 });
            }
        })();
        return true;
    }
    catch {
        return false;
    }
}
export function messageSearchIndexReady(db: DB): boolean {
    try {
        if (presentParts(db).length !== PARTS.length) {
            ready.delete(db);
            if (readState(db))
                try {
                    db.prepare("DELETE FROM meta WHERE k=?").run(STATE);
                }
                catch { }
            return false;
        }
        if (ready.get(db))
            return true;
        const state = readState(db);
        const done = !!state && state.built >= state.target;
        if (done)
            ready.set(db, true);
        return done;
    }
    catch {
        ready.delete(db);
        return false;
    }
}
export function backfillMessageSearchIndex(db: DB, batch = 100): boolean {
    const state = readState(db);
    if (!state)
        return false;
    if (state.built >= state.target)
        return true;
    db.transaction(() => {
        const ids = db.prepare("SELECT id FROM ledger_messages WHERE id > ? AND id <= ? ORDER BY id LIMIT ?")
            .all(state.built, state.target, batch) as {
            id: number;
        }[];
        const hi = ids.length < batch ? state.target : ids.at(-1)!.id;
        db.prepare(`DELETE FROM ${MESSAGE_SEARCH_INDEX} WHERE rowid > ? AND rowid <= ?`).run(state.built, hi);
        db.prepare(`INSERT INTO ${MESSAGE_SEARCH_INDEX}(rowid, body)
      SELECT id, replace(body, char(0), ' ') FROM ledger_messages WHERE id > ? AND id <= ? ORDER BY id`).run(state.built, hi);
        writeState(db, { target: state.target, built: hi });
    }).immediate();
    return messageSearchIndexReady(db);
}
export function scheduleMessageSearchBackfill(db: DB, options: {
    performance?: HubPerformance;
    delayMs?: number;
    batch?: number;
    log?: (line: string) => void;
} = {}): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const log = options.log ?? (line => console.log(line));
    const step = () => {
        if (stopped)
            return;
        let done = false;
        try {
            const work = () => backfillMessageSearchIndex(db, options.batch ?? 100);
            done = options.performance ? options.performance.task("message_search_backfill", work) : work();
        }
        catch (error) {
            log(`earmark search index: backfill stopped (${error instanceof Error ? error.message.slice(0, 120) : "error"}); search keeps scanning`);
            return;
        }
        if (done) {
            log("earmark search index: ready");
            return;
        }
        timer = setTimeout(step, options.delayMs ?? 50);
        timer.unref?.();
    };
    if (initMessageSearchIndex(db) && !messageSearchIndexReady(db)) {
        log("earmark search index: backfilling existing messages");
        timer = setTimeout(step, options.delayMs ?? 50);
        timer.unref?.();
    }
    return () => { stopped = true; if (timer)
        clearTimeout(timer); };
}
