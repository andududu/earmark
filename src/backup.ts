import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { KnowledgeStore } from "./knowledge.js";
import { EARMARK_DIR, KNOWLEDGE_PATH } from "./config.js";
import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { createPrivateFile } from "./private-data.js";
const BACKUP_DIR = path.join(EARMARK_DIR, "backups");
const KEEP = 5;
const DAY = 24 * 3600000;
const MISSING_WIKI = "Database and ontology saved without the wiki. Older wiki backups were retained. Check Git and restore the library if missing. Run earmark wiki init only for a new wiki.";
const AUTOMATIC_DB = /^earmark-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}(?:-\d{2}-\d{3}-[a-f0-9]{8})?\.db$/;
export async function backupNow(db: DB, options: {
    directory?: string;
    knowledgePath?: string;
    alertTo?: string | null;
} = {}): Promise<string> {
    const directory = options.directory ?? BACKUP_DIR, knowledgePath = options.knowledgePath ?? KNOWLEDGE_PATH;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().slice(0, -1).replace(/[:T.]/g, "-");
    const stem = path.join(directory, `earmark-${stamp}-${randomUUID().slice(0, 8)}`);
    const staging = fs.mkdtempSync(path.join(directory, ".pending-"));
    let wiki: "none" | "bundled" | "failed" = "none";
    try {
        createPrivateFile(path.join(staging, "snapshot.db"));
        await db.backup(path.join(staging, "snapshot.db"));
        fs.writeFileSync(path.join(staging, "ontology.json"), JSON.stringify(exportOntology(db), null, 1), { mode: 0o600 });
        try {
            if (fs.lstatSync(knowledgePath, { throwIfNoEntry: false })) {
                const bundle = path.join(staging, "knowledge.bundle");
                await new KnowledgeStore(knowledgePath).backup(bundle);
                fs.renameSync(bundle, `${stem}.knowledge.bundle`);
                wiki = "bundled";
            }
            else if ([".initialized", ".initializing"].some(suffix => fs.lstatSync(knowledgePath + suffix, { throwIfNoEntry: false })) ||
                fs.readdirSync(directory).some(name => /(?:^|[.-])knowledge\.bundle$/i.test(name))) {
                wiki = "failed";
            }
        }
        catch {
            wiki = "failed";
        }
        fs.renameSync(path.join(staging, "ontology.json"), `${stem}.ontology.json`);
        fs.renameSync(path.join(staging, "snapshot.db"), `${stem}.db`);
    }
    finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
    if (wiki === "failed") {
        console.error("earmark:", MISSING_WIKI);
        if (options.alertTo) {
            try {
                backupAlert(db, options.alertTo, "Hub wiki backup missing", MISSING_WIKI, Date.now());
            }
            catch {
                console.error("earmark: could not send the missing wiki alert");
            }
        }
    }
    cleanupBackups(directory, wiki === "bundled");
    return `${stem}.db`;
}
export function exportOntology(db: DB): Record<string, unknown> {
    const all = (sql: string) => db.prepare(sql).all();
    return {
        exported_at: new Date().toISOString(),
        projects: all("SELECT * FROM projects"),
        rules: all("SELECT * FROM rules"),
        ignored_folders: all("SELECT * FROM ignored_folders"),
        assignments: all("SELECT * FROM assignments"),
        pricing: all("SELECT * FROM pricing"),
        machines: all("SELECT id, name, created_at, last_seen FROM machines"),
    };
}
export function pruneBackups(directory = BACKUP_DIR, publishedBundle = false): {
    sets: number;
    files: number;
    bytes: number;
} {
    const result = { sets: 0, files: 0, bytes: 0 };
    if (!fs.existsSync(directory))
        return result;
    const regular = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
    const dbs = fs.readdirSync(directory, { withFileTypes: true })
        .filter((f) => f.isFile() && AUTOMATIC_DB.test(f.name) && regular(path.join(directory, f.name.replace(/\.db$/, ".ontology.json"))))
        .map((f) => f.name.slice(0, -3))
        .sort().reverse();
    let bundled = 0, dbOnly = 0;
    for (const stem of dbs) {
        const hasBundle = regular(path.join(directory, stem + ".knowledge.bundle"));
        if (hasBundle && !publishedBundle)
            continue;
        const rank = hasBundle ? ++bundled : ++dbOnly;
        if (rank <= KEEP)
            continue;
        for (const suffix of hasBundle ? [".db", ".ontology.json", ".knowledge.bundle"] : [".db", ".ontology.json"]) {
            const file = path.join(directory, stem + suffix);
            const stat = fs.lstatSync(file, { throwIfNoEntry: false });
            if (!stat?.isFile())
                continue;
            fs.unlinkSync(file);
            result.files++;
            result.bytes += stat.size;
        }
        result.sets++;
    }
    return result;
}
function cleanupBackups(directory = BACKUP_DIR, publishedBundle = false) {
    try {
        const removed = pruneBackups(directory, publishedBundle);
        if (removed.files)
            console.log(`earmark: backup cleanup removed ${removed.sets} old sets (${removed.files} files), freed ${(removed.bytes / 1024 ** 2).toFixed(1)} MiB`);
    }
    catch (e) {
        console.error("earmark: backup cleanup failed:", e instanceof Error ? e.message : e);
    }
}
export const BACKUP_ALERT_PREFIX = "Hub backup failed";
export function alertBackupFailure(db: DB, to: string, error: string, now = Date.now(), directory = BACKUP_DIR): number | null {
    const newest = newestSet(directory);
    const body = `${error.slice(0, 400)}. Newest complete set: ${newest ?? "none"}. ` +
        "Nothing new is kept until a run succeeds; the next try is in a day or at the next hub restart. " +
        "Hub log: grep 'backup failed'.";
    return backupAlert(db, to, BACKUP_ALERT_PREFIX, body, now);
}
function backupAlert(db: DB, to: string, prefix: string, message: string, now: number): number | null {
    const since = new Date(now - DAY).toISOString();
    if (db.prepare("SELECT 1 FROM ledger_messages WHERE from_handle='earmark' AND to_addr=? AND ts>=? AND body LIKE ? LIMIT 1")
        .get(to, since, `${prefix}%`))
        return null;
    const body = `${prefix}: ${message}`;
    const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'attention')")
        .run(to, body).lastInsertRowid);
    recordMessage(db, id, []);
    queuePlatformWake(db, id, to);
    return id;
}
function newestSet(directory: string): string | null {
    return newestBackupSet(directory)?.stem ?? null;
}
export function newestBackupSet(directory = BACKUP_DIR): {
    stem: string;
    at: number;
} | null {
    try {
        const regular = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
        const stem = fs.readdirSync(directory).filter(n => AUTOMATIC_DB.test(n) && regular(path.join(directory, n)) &&
            regular(path.join(directory, n.replace(/\.db$/, ".ontology.json")))).sort().reverse()[0]?.slice(0, -3);
        return stem ? { stem, at: fs.statSync(path.join(directory, `${stem}.db`)).mtimeMs } : null;
    }
    catch {
        return null;
    }
}
export function scheduleBackups(db: DB, options: {
    directory?: string;
    knowledgePath?: string;
    alertTo?: string | null;
} = {}): () => void {
    cleanupBackups(options.directory);
    console.log(`earmark: keeping ${KEEP} backups per kind; pruning wiki sets only after a new wiki backup`);
    const run = async () => {
        try {
            const dest = await backupNow(db, options);
            console.log(`earmark: backup written → ${dest}`);
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            console.error("earmark: backup failed:", message);
            if (!options.alertTo)
                return;
            try {
                const id = alertBackupFailure(db, options.alertTo, message, Date.now(), options.directory);
                console.log(id ? `earmark: backup failure sent to @${options.alertTo} as ledger ${id}` : `earmark: backup failure not re-sent to @${options.alertTo}: already told in the last day`);
            }
            catch (alert) {
                console.error("earmark: backup failure alert failed:", alert instanceof Error ? alert.message : alert);
            }
        }
    };
    const initial = setTimeout(run, 5 * 60000);
    const backups = setInterval(run, DAY);
    const cleanup = setInterval(() => cleanupBackups(options.directory), DAY);
    return () => { clearTimeout(initial); clearInterval(backups); clearInterval(cleanup); };
}
