import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
export const HISTORY_TABLES = ["thread_turns", "thread_items", "thread_history_projection_state", "thread_realtime_items"] as const;
type Row = Record<string, any>;
export type CodexHistory = {
    thread: Row;
    tables: Record<string, Row[]>;
};
const open = (file: string) => new Database(file, { readonly: true, fileMustExist: true });
export function savedCodexModel(home: string, uuid: string, rollout: string): string | null {
    const file = path.join(home, "state_5.sqlite");
    try {
        if (!fs.lstatSync(file).isFile())
            return null;
        const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
        try {
            const row = db.prepare("SELECT model FROM threads WHERE id=? AND rollout_path=?").get(uuid, rollout) as Row | undefined;
            return typeof row?.model === "string" && row.model ? row.model : null;
        }
        finally {
            db.close();
        }
    }
    catch {
        return null;
    }
}
export function openCodexHistory(home: string, uuid: string) {
    const state = open(path.join(home, "state_5.sqlite"));
    let thread: Row;
    try {
        thread = state.prepare("SELECT * FROM threads WHERE id=?").get(uuid) as Row;
    }
    finally {
        state.close();
    }
    if (!thread)
        throw new Error("Incompatible: Codex has no index entry for this conversation.");
    const db = open(path.join(home, "thread_history_1.sqlite"));
    db.exec("BEGIN");
    db.prepare("SELECT thread_id FROM thread_history_projection_state WHERE thread_id=?").get(uuid);
    return { thread, rows: (table: typeof HISTORY_TABLES[number]) => db.prepare(`SELECT * FROM ${table} WHERE thread_id=?`).iterate(uuid) as IterableIterator<Row>, close: () => db.close() };
}
export function readCodexHistory(home: string, uuid: string): CodexHistory {
    const state = open(path.join(home, "state_5.sqlite"));
    let thread: Row;
    try {
        thread = state.prepare("SELECT * FROM threads WHERE id=?").get(uuid) as Row;
    }
    finally {
        state.close();
    }
    if (!thread)
        throw new Error("Incompatible: Codex has no index entry for this conversation.");
    const history = open(path.join(home, "thread_history_1.sqlite"));
    try {
        return history.transaction(() => ({ thread, tables: Object.fromEntries(HISTORY_TABLES.map((table) => [table, history.prepare(`SELECT * FROM ${table} WHERE thread_id=?`).all(uuid) as Row[]])) }))();
    }
    finally {
        history.close();
    }
}
export function validateCodexHistory(value: any, uuid: string): asserts value is CodexHistory {
    if (!value || value.thread?.id !== uuid || !value.tables || Object.keys(value.tables).length !== HISTORY_TABLES.length)
        throw new Error("Invalid conversation history package.");
    for (const table of HISTORY_TABLES) {
        const rows = value.tables[table];
        if (!Array.isArray(rows) || rows.some((r) => !r || r.thread_id !== uuid || Object.keys(r).some((key) => !/^[a-z_]+$/.test(key))))
            throw new Error("History package includes another conversation.");
    }
}
function cloneSchema(source: string, destination: string) {
    const local = open(source), db = new Database(destination);
    try {
        const schema = local.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END").all() as {
            sql: string;
        }[];
        for (const row of schema)
            db.exec(row.sql);
        for (const row of local.prepare("SELECT * FROM _sqlx_migrations").all() as Row[])
            insert(db, "_sqlx_migrations", row);
    }
    finally {
        db.close();
        local.close();
    }
}
const insertCache = new WeakMap<Database.Database, Map<string, {
    keys: string[];
    statement: Database.Statement;
}>>();
function insert(db: Database.Database, table: string, row: Row, schema = "main") {
    let cache = insertCache.get(db);
    if (!cache) {
        cache = new Map();
        insertCache.set(db, cache);
    }
    const id = `${schema}.${table}`;
    let entry = cache.get(id);
    if (!entry) {
        const keys = (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as {
            name: string;
        }[]).map((c) => c.name);
        entry = { keys, statement: db.prepare(`INSERT INTO ${schema}.${table} (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`) };
        cache.set(id, entry);
    }
    const { keys, statement } = entry;
    if (Object.keys(row).some((k) => !keys.includes(k)) || keys.some((k) => !(k in row)))
        throw new Error("Incompatible Codex history schema. Use matching recent Codex versions on both devices.");
    statement.run(...keys.map((k) => row[k]));
}
function threadAt(thread: Row, file: string, cwd: string): Row {
    const result: Row = { ...thread, rollout_path: file, cwd };
    for (const key of ["project_id", "thread_section_id", "section_position", "section_entered_at_ms"])
        if (key in result)
            result[key] = null;
    return result;
}
export function initializeCodexHistory(localHome: string, stagedHome: string) {
    for (const name of ["state_5.sqlite", "thread_history_1.sqlite"]) {
        if (!fs.existsSync(path.join(localHome, name)))
            throw new Error("Incompatible: open the recent Codex once on this device to initialize its conversation storage.");
        cloneSchema(path.join(localHome, name), path.join(stagedHome, name));
    }
}
export async function stageCodexHistoryFile(localHome: string, stagedHome: string, historyFile: string, file: string, cwd: string) {
    initializeCodexHistory(localHome, stagedHome);
    const state = new Database(path.join(stagedHome, "state_5.sqlite")), db = new Database(path.join(stagedHome, "thread_history_1.sqlite"));
    const lines = createInterface({ input: fs.createReadStream(historyFile), crlfDelay: Infinity });
    try {
        db.exec("BEGIN");
        for await (const line of lines) {
            const { table, row } = JSON.parse(line);
            if (table === "threads")
                insert(state, table, threadAt(row, file, cwd));
            else if (HISTORY_TABLES.includes(table))
                insert(db, table, row);
            else
                throw new Error("Invalid history table.");
        }
        db.exec("COMMIT");
    }
    finally {
        lines.close();
        state.close();
        db.close();
    }
}
export function lastCompletedTurn(home: string, uuid: string, bytes: number): string {
    const db = open(path.join(home, "thread_history_1.sqlite"));
    try {
        const row = db.prepare("SELECT turn_id FROM thread_turns WHERE thread_id=? AND status='completed' AND rollout_end_byte_offset<=? ORDER BY rollout_ordinal DESC LIMIT 1").get(uuid, bytes) as {
            turn_id: string;
        } | undefined;
        if (!row)
            throw new Error("This conversation has no completed turn to copy yet.");
        return row.turn_id;
    }
    finally {
        db.close();
    }
}
export function stageCodexHistory(localHome: string, stagedHome: string, history: CodexHistory, file: string, cwd: string) {
    initializeCodexHistory(localHome, stagedHome);
    const state = new Database(path.join(stagedHome, "state_5.sqlite"));
    try {
        insert(state, "threads", threadAt(history.thread, file, cwd));
    }
    finally {
        state.close();
    }
    const db = new Database(path.join(stagedHome, "thread_history_1.sqlite"));
    try {
        db.transaction(() => { for (const table of HISTORY_TABLES)
            for (const row of history.tables[table])
                insert(db, table, row); })();
    }
    finally {
        db.close();
    }
}
export function materializeCodexHistory(home: string, uuid: string, source: CodexHistory | string, endOrdinal: number, endByteOffset: number, offsetDelta: number) {
    const db = new Database(path.join(home, "thread_history_1.sqlite"), { fileMustExist: true });
    try {
        db.transaction(() => {
            for (const table of HISTORY_TABLES)
                db.prepare(`DELETE FROM ${table} WHERE thread_id=?`).run(uuid);
            for (const table of ["thread_turns", "thread_items", "thread_realtime_items"] as const) {
                if (typeof source === "string") {
                    const keys = (db.prepare(`PRAGMA table_info(${table})`).all() as {
                        name: string;
                    }[]).map((r) => r.name);
                    const values: (string | number)[] = [];
                    const select = keys.map((key) => {
                        if (key === "thread_id") {
                            values.push(uuid);
                            return "?";
                        }
                        if (["rollout_byte_offset", "rollout_end_byte_offset"].includes(key)) {
                            values.push(offsetDelta);
                            return `"${key}" + ?`;
                        }
                        return `"${key}"`;
                    });
                    values.push(source, endOrdinal);
                    const updated = keys.includes("updated_at_ordinal") ? " AND (updated_at_ordinal IS NULL OR updated_at_ordinal < ?)" : "";
                    if (updated)
                        values.push(endOrdinal);
                    db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(",")}) SELECT ${select.join(",")} FROM ${table} WHERE thread_id=? AND rollout_ordinal < ?${updated}`).run(...values);
                    continue;
                }
                for (const item of source.tables[table]) {
                    if (item.rollout_ordinal >= endOrdinal || (item.updated_at_ordinal != null && item.updated_at_ordinal >= endOrdinal))
                        continue;
                    const row: Row = { ...item, thread_id: uuid };
                    for (const field of ["rollout_byte_offset", "rollout_end_byte_offset"])
                        if (typeof row[field] === "number")
                            row[field] += offsetDelta;
                    insert(db, table, row);
                }
            }
            insert(db, "thread_history_projection_state", { thread_id: uuid, next_rollout_byte_offset: endByteOffset + offsetDelta, next_rollout_ordinal: endOrdinal });
        })();
    }
    finally {
        db.close();
    }
}
export function installCodexHistory(localHome: string, stagedHome: string, uuid: string, file: string, cwd: string): string {
    const relative = path.relative(fs.realpathSync(stagedHome), fs.realpathSync(file));
    if (!relative.startsWith("sessions/") || relative.includes("..") || !relative.endsWith(`${uuid}.jsonl`))
        throw new Error("Unexpected native fork path.");
    const destination = path.join(localHome, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination))
        throw new Error("This copied conversation already exists on the destination.");
    const db = new Database(path.join(localHome, "state_5.sqlite"), { fileMustExist: true });
    const history = openCodexHistory(stagedHome, uuid);
    let copied = false;
    try {
        db.prepare("ATTACH DATABASE ? AS history").run(path.join(localHome, "thread_history_1.sqlite"));
        db.transaction(() => {
            insert(db, "threads", threadAt(history.thread, destination, cwd));
            for (const table of HISTORY_TABLES)
                for (const row of history.rows(table))
                    insert(db, table, row, "history");
            fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
            copied = true;
        }).immediate();
    }
    catch (error) {
        if (copied)
            fs.rmSync(destination, { force: true });
        throw error;
    }
    finally {
        history.close();
        db.close();
    }
    return destination;
}
