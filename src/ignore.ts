import { discardCopyArchive, pruneCopyArchives } from "./copy-store.js";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { DB } from "./db.js";
import type { IngestBatch } from "./types.js";
import { forgetConversationSession } from "./conversation-store.js";
import { clearConversationRefresh, deleteSessionPathEvidence, exclusionPaths, normalizeObservedPath, publishPolicyRevision, MAX_REFRESH_REQUESTS, observeCanonicalPath, recordPolicyPathEvidence, recordSessionPathEvidence, requestConversationRefresh, sessionPathExclusion, sessionTextEvidence, validPolicyPathPage, validSessionPathEvidence, type PathResolver, type ArchiveSourceScope, type ArchiveTextAccess, type ArchiveWithholdReason, type SessionPathEvidence } from "./path-evidence.js";
export type IgnoredFolder = {
    id: number;
    machine: string;
    path: string;
    created_at: string;
};
export function folderPath(value: unknown): string {
    if (typeof value !== "string" || !value.startsWith("/") || value.length > 2048 || /[\x00-\x1f\\*?\[\]]/.test(value)) {
        throw new Error("Use an absolute folder path, without wildcards.");
    }
    const normalized = path.posix.normalize(value).replace(/\/$/, "");
    if (!normalized)
        throw new Error("Choose a folder below the filesystem root.");
    return normalized;
}
export function withinFolder(cwd: string | null | undefined, folder: string): boolean {
    if (!cwd || !cwd.startsWith("/"))
        return false;
    const value = path.posix.normalize(cwd).replace(/\/$/, "");
    const root = path.posix.normalize(folder).replace(/\/$/, "");
    return value === root || value.startsWith(`${root}/`);
}
export function withinExcludedFolder(cwd: string | null | undefined, folder: string): boolean {
    const root = normalizeObservedPath(folder);
    return root !== null && root !== "/" && withinFolder(cwd, root);
}
export function withinLocalFolder(cwd: string | null | undefined, folder: string, io?: PathResolver): boolean {
    if (!cwd || !cwd.startsWith("/"))
        return false;
    const root = observeCanonicalPath(folder, io).canonicalPath;
    if (normalizeObservedPath(root) === "/") {
        console.warn("[earmark] Skipping ignored folder: it resolves to the filesystem root.");
        return false;
    }
    return withinExcludedFolder(observeCanonicalPath(cwd, io).canonicalPath, root);
}
export const INCOGNITO_RELATIVE = ".earmark/incognito-chats";
export function incognitoRootPath(folder: string | null | undefined): boolean {
    if (!folder || !folder.startsWith("/"))
        return false;
    const value = path.posix.normalize(folder).replace(/\/$/, "");
    return value.endsWith(`/${INCOGNITO_RELATIVE}`) && value.length > INCOGNITO_RELATIVE.length + 2;
}
export function reservedIncognitoPath(db: DB, machine: string, cwd: string | null | undefined): boolean {
    if (!incognitoPath(cwd))
        return false;
    const m = /\/\.earmark\/incognito-chats\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/
        .exec(path.posix.normalize(cwd!));
    if (!m || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get())
        return false;
    return !!db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND (cwd=? OR cwd LIKE ?)").get(machine, `~/${INCOGNITO_RELATIVE}/${m[1]}`, `%/${INCOGNITO_RELATIVE}/${m[1]}`);
}
export function incognitoPath(cwd: string | null | undefined): boolean {
    if (!cwd || !cwd.startsWith("/"))
        return false;
    const value = path.posix.normalize(cwd).replace(/\/$/, "");
    return value.includes(`/${INCOGNITO_RELATIVE}/`) || value.endsWith(`/${INCOGNITO_RELATIVE}`);
}
export function ignoredFolders(db: DB, machine?: string): IgnoredFolder[] {
    return db.prepare(`SELECT * FROM ignored_folders ${machine ? "WHERE machine=?" : ""} ORDER BY machine,path`).all(...(machine ? [machine] : [])) as IgnoredFolder[];
}
export function ignoresPath(db: DB, machine: string, cwd: string | null | undefined): boolean {
    return reservedIncognitoPath(db, machine, cwd) || exclusionPaths(db, machine).some(root => withinExcludedFolder(cwd, root));
}
export function ignoredSession(db: DB, machine: string, uuid: string): boolean {
    return !!db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(machine, uuid);
}
export function forgetSession(db: DB, machine: string, machineId: number, key: string, uuid: string): number {
    const id = `${machineId}:${key}`;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_removal_jobs'").get() &&
        db.prepare("SELECT 1 FROM agent_removal_jobs WHERE session_ref=? AND state IN ('preparing','verifying','removing') AND json_extract(target_json,'$.machine')=? AND json_extract(target_json,'$.key')=?")
            .get(createHash("sha256").update(JSON.stringify(uuid)).digest("hex"), machine, key))
        return 0;
    db.prepare("INSERT OR IGNORE INTO ignored_sessions(machine,session_key,session_uuid) VALUES (?,?,?)").run(machine, key, uuid);
    if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid))
        forgetConversationSession(db, machineId, uuid);
    const projects = db.prepare("SELECT project_id FROM assignments WHERE session_id=?").all(id) as {
        project_id: number;
    }[];
    for (const table of ["events", "assignments", "classifier_feedback", "session_tags"]) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
            db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(id);
    }
    deleteSessionPathEvidence(db, machineId, key);
    clearConversationRefresh(db, machine, key);
    db.prepare("DELETE FROM session_runtime WHERE machine=? AND session_uuid=?").run(machine, uuid);
    db.prepare("DELETE FROM runtime_events WHERE machine=? AND session_uuid=?").run(machine, uuid);
    db.prepare("DELETE FROM runtime_wakes WHERE machine=? AND session_uuid=?").run(machine, uuid);
    db.prepare("DELETE FROM wake_requests WHERE machine=? AND session_uuid=?").run(machine, uuid);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ledger_agents'").get())
        db.prepare("DELETE FROM wake_requests WHERE from_handle IN (SELECT handle FROM ledger_agents WHERE machine=? AND session_uuid=?)").run(machine, uuid);
    const snapshot = db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=?").get(machine) as {
        panes_json: string;
    } | undefined;
    if (snapshot)
        db.prepare("UPDATE tmux_inventory SET panes_json=? WHERE machine=?").run(JSON.stringify(JSON.parse(snapshot.panes_json).filter((p: any) => p.session_uuid !== uuid)), machine);
    const n = db.prepare("DELETE FROM sessions WHERE id=?").run(id).changes;
    for (const { project_id: pid } of projects) {
        if (!db.prepare("SELECT 1 FROM assignments WHERE project_id=? UNION ALL SELECT 1 FROM todos WHERE project_id=? UNION ALL SELECT 1 FROM todo_groups WHERE project_id=? LIMIT 1").get(pid, pid, pid)) {
            db.prepare("DELETE FROM projects WHERE id=? AND auto=1").run(pid);
        }
    }
    return n;
}
export function addIgnoredFolder(db: DB, machine: string, rawPath: unknown, localMachine?: string) {
    const value = folderPath(rawPath);
    const device = db.prepare("SELECT id FROM machines WHERE name=?").get(machine) as {
        id: number;
    } | undefined;
    if (!device)
        throw new Error("Choose a known device.");
    const paths = new Set([value]);
    if (machine === localMachine) {
        let resolved: string | undefined;
        try {
            resolved = fs.realpathSync.native(value);
        }
        catch (error) {
            if (!["ENOENT", "ENODEV", "ESTALE"].includes((error as NodeJS.ErrnoException)?.code ?? ""))
                throw error;
        }
        if (resolved !== undefined)
            paths.add(folderPath(resolved));
    }
    return db.transaction(() => {
        publishPolicyRevision(db, machine);
        for (const p of paths)
            db.prepare("INSERT OR IGNORE INTO ignored_folders(machine,path) VALUES (?,?)").run(machine, p);
        let removed = 0;
        const rows = db.prepare("SELECT s.id,s.session_uuid,s.cwd,s.machine_id FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=?").all(machine) as any[];
        const pathExcluded = sessionPathExclusion(db, device.id, machine, exclusionPaths(db, machine, machine === localMachine));
        for (const s of rows) {
            const key = s.id.slice(String(s.machine_id).length + 1);
            const cwd = machine === localMachine && s.cwd ? observeCanonicalPath(s.cwd).canonicalPath : s.cwd;
            if (pathExcluded(key, cwd))
                removed += forgetSession(db, machine, s.machine_id, key, s.session_uuid);
        }
        purgeExcludedDerivedHistory(db, machine, localMachine);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_messages'").get()) {
            for (const row of db.prepare(`SELECT DISTINCT c.harness||':'||c.session_uuid AS session_key
        FROM conversation_messages c JOIN machines m ON m.id=c.machine_id WHERE m.name=? LIMIT ?`)
                .all(machine, MAX_REFRESH_REQUESTS) as {
                session_key: string;
            }[])
                requestConversationRefresh(db, machine, row.session_key, "path_evidence_stale");
        }
        return { removed_sessions: removed, folders: ignoredFolders(db) };
    })();
}
export function purgeExcludedDerivedHistory(db: DB, machine: string, localMachine?: string): void {
    const roots = exclusionPaths(db, machine, machine === localMachine);
    const compare = machine === localMachine ? withinLocalFolder : withinExcludedFolder;
    const excluded = (cwd: string | null | undefined) => reservedIncognitoPath(db, machine, cwd) || roots.some(root => compare(cwd, root));
    const copies = db.prepare("SELECT launch_id,source_cwd FROM session_copies WHERE source_machine=?").all(machine) as {
        launch_id: number;
        source_cwd: string;
    }[];
    for (const copy of copies)
        if (excluded(copy.source_cwd)) {
            discardCopyArchive(db, copy.launch_id);
            db.prepare("DELETE FROM launches WHERE id=?").run(copy.launch_id);
        }
    for (const table of ["launches", "kills", "loops"]) {
        const items = db.prepare(`SELECT id,cwd FROM ${table} WHERE machine=?`).all(machine) as any[];
        const own = table === "launches" && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get()
            ? new Set((db.prepare("SELECT launch_id FROM incognito_chats WHERE machine=?").all(machine) as {
                launch_id: number;
            }[]).map(r => r.launch_id)) : new Set<number>();
        for (const item of items)
            if (!own.has(item.id) && excluded(item.cwd)) {
                if (table === "launches") {
                    if (db.prepare("SELECT 1 FROM session_copies WHERE launch_id=?").get(item.id))
                        discardCopyArchive(db, item.id);
                    db.prepare("DELETE FROM runtime_events WHERE machine=? AND launch_id=?").run(machine, item.id);
                }
                db.prepare(`DELETE FROM ${table} WHERE id=?`).run(item.id);
            }
    }
    const rules = db.prepare("SELECT r.id,r.pattern,r.machine_id FROM rules r LEFT JOIN machines m ON m.id=r.machine_id WHERE r.kind='cwd_prefix' AND (m.name=? OR r.machine_id IS NULL)").all(machine) as any[];
    const otherFolders = db.prepare("SELECT s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name!=?").all(machine) as {
        cwd: string | null;
    }[];
    for (const r of rules)
        if (excluded(r.pattern) && (r.machine_id !== null || !otherFolders.some((s) => withinFolder(s.cwd, r.pattern))))
            db.prepare("DELETE FROM rules WHERE id=?").run(r.id);
    if (machine === localMachine && (db.prepare("PRAGMA table_info(cursors)").all() as any[]).some((c) => c.name === "state_json")) {
        for (const row of db.prepare("SELECT file,state_json FROM cursors WHERE state_json IS NOT NULL").all() as any[]) {
            try {
                if (excluded(JSON.parse(row.state_json)?.session?.cwd)) {
                    db.prepare("UPDATE cursors SET state_json=NULL WHERE file=?").run(row.file);
                    db.prepare("INSERT OR IGNORE INTO ignored_files(file) VALUES (?)").run(row.file);
                }
            }
            catch { }
        }
    }
    pruneCopyArchives(db);
}
export interface ConversationGateReport {
    withheld: number;
    reason: ArchiveWithholdReason | null;
}
export function filterIngest(db: DB, batch: IngestBatch, machineId: number, report?: ConversationGateReport): IngestBatch {
    const folders = ignoredFolders(db, batch.machineName);
    const known = new Map<string, string | null>();
    const evidence = new Map<string, SessionPathEvidence | null>();
    const reportedPolicy = validPolicyPathPage(batch.policyPaths).paths;
    recordPolicyPathEvidence(db, batch.machineName, batch.policyPaths);
    const learnedFolders = reportedPolicy.length > 0;
    const excluded = new Set((db.prepare("SELECT session_key FROM ignored_sessions WHERE machine=?").all(batch.machineName) as any[]).map((r) => r.session_key));
    const pathExcluded = sessionPathExclusion(db, machineId, batch.machineName);
    for (const s of batch.sessions) {
        const previous = db.prepare("SELECT cwd FROM sessions WHERE id=?").get(`${machineId}:${s.sessionKey}`) as {
            cwd: string | null;
        } | undefined;
        const cwd = s.cwd || previous?.cwd || null;
        const observed = validSessionPathEvidence(s.pathEvidence);
        const reported = observed && observed.originalPath === normalizeObservedPath(s.cwd ?? cwd) ? observed : null;
        if (excluded.has(s.sessionKey) || pathExcluded(s.sessionKey, cwd, reported)) {
            forgetSession(db, batch.machineName, machineId, s.sessionKey, s.sessionUuid);
            excluded.add(s.sessionKey);
        }
        else {
            known.set(s.sessionKey, cwd);
            if (reported) {
                recordSessionPathEvidence(db, machineId, batch.machineName, s.sessionKey, reported);
            }
            evidence.set(s.sessionKey, reported);
        }
    }
    if (learnedFolders && folders.length) {
        for (const row of db.prepare("SELECT id,session_uuid,machine_id,cwd FROM sessions WHERE machine_id=?").all(machineId) as any[]) {
            const key = row.id.slice(String(row.machine_id).length + 1);
            if (excluded.has(key) || pathExcluded(key, row.cwd)) {
                forgetSession(db, batch.machineName, machineId, key, row.session_uuid);
                excluded.add(key);
            }
        }
        purgeExcludedDerivedHistory(db, batch.machineName);
    }
    const allowed = (key: string) => {
        if (excluded.has(key))
            return false;
        if (!folders.length)
            return true;
        if (!known.has(key))
            known.set(key, (db.prepare("SELECT cwd FROM sessions WHERE id=?").get(`${machineId}:${key}`) as any)?.cwd || null);
        return !!known.get(key) && !pathExcluded(key, known.get(key), evidence.get(key));
    };
    const textDecisions = new Map<string, ArchiveWithholdReason | null>();
    const access = new Map<string, ArchiveTextAccess>();
    const textAllowed = (message: {
        sessionKey: string;
        provenance: ArchiveSourceScope;
    }) => {
        const key = message.sessionKey;
        if (!allowed(key))
            return false;
        const cwd = known.get(key);
        if (typeof cwd !== "string" || !cwd.startsWith("/"))
            return true;
        if (!access.has(key)) {
            const decision = sessionTextEvidence(db, machineId, batch.machineName, key, evidence.get(key));
            access.set(key, decision);
            textDecisions.set(key, decision.allowed ? null : decision.reason);
        }
        const decision = access.get(key)!;
        if (!decision.allowed)
            return false;
        if (decision.covers(message))
            return true;
        textDecisions.set(key, "path_evidence_legacy");
        return false;
    };
    const conversation = batch.conversation?.filter(message => textAllowed(message));
    if (batch.conversation) {
        for (const key of new Set(batch.conversation.map(message => message.sessionKey))) {
            const reason = textDecisions.get(key);
            if (reason)
                requestConversationRefresh(db, batch.machineName, key, reason);
            else if (reason === null && conversation?.some(message => message.sessionKey === key))
                clearConversationRefresh(db, batch.machineName, key);
        }
    }
    if (report && batch.conversation) {
        report.withheld = batch.conversation.filter(message => allowed(message.sessionKey) && !textAllowed(message)).length;
        report.reason = report.withheld
            ? batch.conversation.map(message => textDecisions.get(message.sessionKey) ?? null).find(reason => reason !== null) ?? null
            : null;
    }
    return { ...batch, sessions: batch.sessions.filter((s) => allowed(s.sessionKey)), events: batch.events.filter((e) => allowed(e.sessionKey)),
        ...(batch.conversation ? { conversation: conversation ?? [] } : {}) };
}
