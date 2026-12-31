import { harnessProfileHome } from "./harness-profile.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "./db.js";
import { UUID, agentPath } from "./tmux-runtime.js";
import { launchExecutor, CLAUDE_FEEDBACK_SETTINGS } from "./launch-defaults.js";
import { INCOGNITO_RELATIVE, incognitoRootPath } from "./ignore.js";
export const INCOGNITO_ROOT = path.join(os.homedir(), ".earmark", "incognito-chats");
export const INCOGNITO_EXECUTOR = 13;
export const INCOGNITO_STARTING_MAX = 2, INCOGNITO_HOURLY_MAX = 6;
export const INCOGNITO_INSTRUCTIONS = "This is a private incognito conversation with Owner. Do not register with Earmark, fetch team inboxes, publish messages/status, write shared knowledge or use shared agent memory. The normal team messaging instructions do not apply to this private session. Work only on Owner's direct requests. Do not use Owner Messenger unless explicitly instructed by Owner. Keep private content in this conversation and its private working directory unless Owner explicitly directs a particular external action. Do not start subagents or move the native session to another working directory. Other standing safety and consent instructions remain in force.";
export type IncognitoRow = {
    handle: string;
    launch_id: number;
    machine: string;
    harness: string;
    cwd: string;
    session_uuid: string | null;
    target_json: string | null;
    created_at: string;
    live: number;
    ended_at?: string | null;
    pane_seen_at?: string | null;
    status?: string;
    tmux_target?: string | null;
};
export function initIncognito(db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS incognito_chats (
  handle TEXT PRIMARY KEY,launch_id INTEGER UNIQUE NOT NULL,machine TEXT NOT NULL,harness TEXT NOT NULL,cwd TEXT UNIQUE NOT NULL,
  session_uuid TEXT,target_json TEXT,created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),live INTEGER NOT NULL DEFAULT 0
 )`);
    for (const col of ["ended_at TEXT", "pane_seen_at TEXT"])
        try {
            db.exec(`ALTER TABLE incognito_chats ADD COLUMN ${col}`);
        }
        catch { }
}
export const INCOGNITO_GONE_MS = 10 * 60000;
const INVENTORY_FRESH_MS = 3 * 60000;
export function privateLaunch(db: DB, id: number): IncognitoRow | undefined {
    return db.prepare("SELECT * FROM incognito_chats WHERE launch_id=?").get(id) as IncognitoRow | undefined;
}
export function privateAgent(db: DB, handle: string): IncognitoRow | undefined {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get())
        return;
    return db.prepare("SELECT * FROM incognito_chats WHERE handle=?").get(handle) as IncognitoRow | undefined;
}
export function privateAgents(db: DB) {
    return (db.prepare("SELECT i.*,l.status,l.tmux_target FROM incognito_chats i JOIN launches l ON l.id=i.launch_id WHERE i.ended_at IS NULL ORDER BY i.created_at DESC").all() as IncognitoRow[]).map(r => ({
        handle: r.handle, display_name: `Incognito ${r.handle.slice(-4)}`, machine: r.machine, harness: r.harness, session_harness: r.harness,
        session_uuid: r.session_uuid, session_id: null, cwd: r.cwd, tmux_target: r.tmux_target, title: null, purpose: null, bio: null, external: 0,
        registered_at: r.created_at, last_seen: r.created_at, last_at: null, active: 0, running: !!r.live, runtime_seen_at: null, runtime_state: "incognito", can_revive: 0, can_force_revive: 0, incognito: true,
    }));
}
export function mapPrivateAgent(a: ReturnType<typeof privateAgents>[number]) {
    return { handle: a.handle, display_name: a.display_name, machine: a.machine, harness: a.harness, running: a.running, incognito: true as const, runtime_state: "incognito", external: 0 };
}
export function reserveIncognito(db: DB, launch: {
    machine: string;
    harness: string;
    model: string | null;
    effort: string | null;
    requestedBy: string;
}) {
    const id = randomUUID(), handle = `incognito-${id.replaceAll('-', '').slice(0, 16)}`, cwd = `~/${INCOGNITO_RELATIVE}/${id}`;
    const info = db.prepare("INSERT INTO launches(machine,harness,cwd,prompt,model,requested_by,agent_name,no_prompt,executor_version,reasoning_effort) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(launch.machine, launch.harness, cwd, "", launch.model, launch.requestedBy, `Incognito ${handle.slice(-4)}`, 1, launchExecutor(launch.harness, launch.effort, INCOGNITO_EXECUTOR), launch.effort);
    const launchId = Number(info.lastInsertRowid);
    db.prepare("INSERT INTO incognito_chats(handle,launch_id,machine,harness,cwd) VALUES (?,?,?,?,?)").run(handle, launchId, launch.machine, launch.harness, cwd);
    return { id: launchId, agent_name: `Incognito ${handle.slice(-4)}`, handle, machine: launch.machine, harness: launch.harness, incognito: true, chat: `#chats?agent=${handle}` };
}
export function incognitoLimit(db: DB, machine: string): string | null {
    const starting = (db.prepare("SELECT count(*) n FROM incognito_chats i JOIN launches l ON l.id=i.launch_id WHERE i.machine=? AND l.status IN ('pending','claimed')").get(machine) as {
        n: number;
    }).n;
    if (starting >= INCOGNITO_STARTING_MAX)
        return `${machine} is already starting ${starting} incognito chats.`;
    const recent = (db.prepare("SELECT count(*) n FROM incognito_chats WHERE machine=? AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')").get(machine) as {
        n: number;
    }).n;
    return recent >= INCOGNITO_HOURLY_MAX ? `${machine} has started ${recent} incognito chats in the last hour.` : null;
}
export function reportedIncognitoFolder(reserved: string, reported: unknown): string | null {
    if (typeof reported !== "string" || !reported.startsWith("/") || reported.length > 1024 || /[\x00-\x1f\\]/.test(reported))
        return null;
    if (path.posix.normalize(reported) !== reported)
        return null;
    const id = path.posix.basename(reserved);
    if (!UUID.test(id) || path.posix.basename(reported) !== id || !incognitoRootPath(path.posix.dirname(reported)))
        return null;
    return reserved.startsWith("/") && reserved !== reported ? null : reported;
}
export function prepareIncognito(cwd: string) {
    const root = path.resolve(INCOGNITO_ROOT), folder = path.resolve(cwd);
    if (path.dirname(folder) !== root || !UUID.test(path.basename(folder)))
        throw Error("Invalid incognito directory.");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== root)
        throw Error("Incognito root must be a real private directory.");
    fs.mkdirSync(folder, { mode: 0o700 });
    for (const name of ["AGENTS.md", "CLAUDE.md"])
        fs.writeFileSync(path.join(folder, name), `# Private incognito session\n\n${INCOGNITO_INSTRUCTIONS}\n`, { mode: 0o600, flag: "wx" });
}
export function incognitoArguments(harness: string, freshUuid?: string): string[] {
    if (harness === "codex")
        return ["-c", "features.hooks=false", "-c", "features.memories=false", "-c", "features.multi_agent=false", "-c", "history.persistence=\"none\"", "-c", `developer_instructions=${JSON.stringify(INCOGNITO_INSTRUCTIONS)}`];
    if (harness === "claude-code" && freshUuid && UUID.test(freshUuid))
        return ["--session-id", freshUuid, "--settings", JSON.stringify({ ...CLAUDE_FEEDBACK_SETTINGS, disableAllHooks: true, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }), "--append-system-prompt", INCOGNITO_INSTRUCTIONS];
    throw Error("Unsupported incognito harness.");
}
export function incognitoCodexUuid(cwd: string, since: number, home = os.homedir()): string | null {
    const found = new Set<string>();
    const visit = (dir: string, depth: number) => {
        if (depth > 5)
            return;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
                visit(p, depth + 1);
                continue;
            }
            if (!e.isFile() || !e.name.endsWith('.jsonl'))
                continue;
            const stat = fs.statSync(p);
            if (stat.mtimeMs < since - 2000)
                continue;
            const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
                const b = Buffer.alloc(Math.min(stat.size, 32768));
                fs.readSync(fd, b, 0, b.length, 0);
                const first = b.toString('utf8').split('\n')[0];
                let o: any;
                try {
                    o = JSON.parse(first);
                }
                catch {
                    continue;
                }
                if (o.type === 'session_meta' && o.payload?.cwd === cwd && UUID.test(o.payload.id || ''))
                    found.add(o.payload.id);
            }
            finally {
                fs.closeSync(fd);
            }
        }
    };
    visit(path.join(harnessProfileHome("codex", home, home === os.homedir() ? process.env : {}), "sessions"), 0);
    return found.size === 1 ? [...found][0] : null;
}
export function incognitoStatusUuid(screen: string, cwd: string): string | null {
    const sessions = [...screen.matchAll(/^\s*Session:\s+([a-f0-9-]+)\s*$/gm)].map(m => m[1]);
    const folders = [...screen.matchAll(/^\s*Directory:\s+(.+?)\s*$/gm)].map(m => m[1].replace(/^~(?=\/|$)/, os.homedir()));
    return sessions.length === 1 && UUID.test(sessions[0]) && folders.length === 1 && folders[0] === fs.realpathSync(cwd) ? sessions[0] : null;
}
export function verifyPrivateCodex(binary: string) {
    const result = execFileSync(binary, ["-c", "features.hooks=false", "-c", "features.memories=false", "-c", "features.multi_agent=false", "features", "list"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: agentPath(null) } });
    for (const feature of ["hooks", "memories", "multi_agent"]) {
        const line = result.split("\n").find(l => l.trim().startsWith(feature + " ") || l.trim().startsWith(feature + "\t"));
        if (!line || !/\bfalse\s*$/.test(line))
            throw Error("This Codex build could not confirm private startup settings.");
    }
}
export function notePrivatePanes(db: DB, machine: string, panes: {
    launch_id?: unknown;
    session_uuid?: unknown;
    dead?: unknown;
}[]): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incognito_chats'").get())
        return;
    const stamp = db.prepare("UPDATE incognito_chats SET pane_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE machine=? AND ended_at IS NULL AND (launch_id=? OR (session_uuid IS NOT NULL AND session_uuid=?))");
    for (const p of panes)
        if (p && !p.dead)
            stamp.run(machine, Number(p.launch_id) || 0, typeof p.session_uuid === "string" ? p.session_uuid : "");
}
function privateTarget(r: IncognitoRow): string | null {
    try {
        const t = r.target_json ? JSON.parse(r.target_json) : null;
        return typeof t?.pane === "string" && /^%\d+$/.test(t.pane) ? t.pane : null;
    }
    catch {
        return null;
    }
}
export function endIncognito(db: DB, handle: string, requestedBy: string, now = Date.now()): {
    ok: true;
    stopped: boolean;
    already?: boolean;
} | {
    ok: false;
    error: string;
} {
    return db.transaction(() => {
        const r = db.prepare("SELECT * FROM incognito_chats WHERE handle=?").get(handle) as IncognitoRow | undefined;
        if (!r)
            return { ok: false as const, error: "unknown incognito chat" };
        if (r.ended_at)
            return { ok: true as const, stopped: false, already: true };
        let stopped = false;
        if (r.session_uuid) {
            if (!db.prepare("SELECT 1 FROM kills WHERE lower(machine)=lower(?) AND session_uuid=? AND status IN ('pending','claimed')").get(r.machine, r.session_uuid)) {
                db.prepare("INSERT INTO kills (machine, session_uuid, harness, cwd, requested_by, tmux_pane_id) VALUES (?,?,?,?,?,?)")
                    .run(r.machine.toLowerCase(), r.session_uuid, r.harness, r.cwd, requestedBy, privateTarget(r));
                stopped = true;
            }
        }
        db.prepare("UPDATE incognito_chats SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),live=0 WHERE handle=?").run(handle);
        return { ok: true as const, stopped };
    }).immediate();
}
export function sweepIncognito(db: DB, now = Date.now()): string[] {
    const ended: string[] = [];
    const rows = db.prepare("SELECT i.*,l.status,l.created_at launch_at,l.done_at launch_done FROM incognito_chats i JOIN launches l ON l.id=i.launch_id WHERE i.ended_at IS NULL").all() as (IncognitoRow & {
        launch_at: string;
        launch_done: string | null;
    })[];
    const end = db.prepare("UPDATE incognito_chats SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),live=0 WHERE handle=?");
    const inventory = db.prepare("SELECT updated_at FROM tmux_inventory WHERE machine=? COLLATE NOCASE");
    for (const r of rows) {
        if (r.status === "failed" || r.status === "cancelled") {
            end.run(r.handle);
            ended.push(r.handle);
            continue;
        }
        if (r.status !== "launched")
            continue;
        const inv = inventory.get(r.machine) as {
            updated_at: string;
        } | undefined;
        if (!inv || now - Date.parse(inv.updated_at) > INVENTORY_FRESH_MS)
            continue;
        const seen = Date.parse(r.pane_seen_at ?? r.launch_done ?? r.launch_at);
        if (Number.isFinite(seen) && now - seen >= INCOGNITO_GONE_MS) {
            end.run(r.handle);
            ended.push(r.handle);
        }
    }
    return ended;
}
