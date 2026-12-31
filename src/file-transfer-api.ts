import type { Hono } from "hono";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DB } from "./db.js";
import { ignoredFolders, ignoredSession, ignoresPath, incognitoPath } from "./ignore.js";
import { recordMessage } from "./team-space.js";
import { queuePlatformWake } from "./wake-requests.js";
import { UUID } from "./tmux-runtime.js";
import { deniedRelative, homeRelative, safeDestName, SHA256, sourcePathSyntax, FILE_TRANSFER_MAX_BYTES } from "./file-transfer-policy.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
type Row = {
    id: number;
    request_id: string;
    requester_handle: string;
    requester_session: string;
    requester_machine: string;
    source_machine: string;
    source_path: string;
    dest_machine: string;
    dest_name: string;
    expected_sha256: string | null;
    state: string;
    size: number | null;
    sha256: string | null;
    dest_path: string | null;
    error: string | null;
    source_claim: string | null;
    dest_claim: string | null;
    created_at: string;
    expires_at: string;
    source_claimed_at: string | null;
    staged_at: string | null;
    dest_claimed_at: string | null;
    finished_at: string | null;
    notice_message_id: number | null;
};
export const FILE_TRANSFER_STATES = ["pending", "source_claimed", "staged", "dest_claimed", "done", "failed", "expired"] as const;
const OPEN = "('pending','source_claimed','staged','dest_claimed')";
const CLAIM_DEADLINE_MINUTES = 60;
export const MAX_OPEN_PER_REQUESTER = 5;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const RESERVED = new Set(["human", "siteowner", "earmark", "all"]);
const now = () => new Date().toISOString();
export function initFileTransfers(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS file_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    requester_handle TEXT NOT NULL, requester_session TEXT NOT NULL, requester_machine TEXT NOT NULL,
    source_machine TEXT NOT NULL, source_path TEXT NOT NULL,
    dest_machine TEXT NOT NULL, dest_name TEXT NOT NULL, expected_sha256 TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    size INTEGER, sha256 TEXT, dest_path TEXT, error TEXT,
    source_claim TEXT, dest_claim TEXT,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    source_claimed_at TEXT, staged_at TEXT, dest_claimed_at TEXT, finished_at TEXT,
    notice_message_id INTEGER,
    UNIQUE(requester_handle, request_id));
  CREATE INDEX IF NOT EXISTS file_transfers_source ON file_transfers(source_machine, state, id);
  CREATE INDEX IF NOT EXISTS file_transfers_dest ON file_transfers(dest_machine, state, id);
  CREATE TABLE IF NOT EXISTS file_transfer_devices (machine TEXT PRIMARY KEY, protocol INTEGER NOT NULL, seen_at TEXT NOT NULL);`);
}
const temporary = new WeakMap<DB, string>();
export function fileTransferStagingDir(db: DB): string {
    if (db.name && db.name !== ":memory:")
        return path.resolve(db.name) + ".file-transfers";
    let dir = temporary.get(db);
    if (!dir) {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "earmark-file-transfers-"));
        temporary.set(db, dir);
    }
    return dir;
}
export function stagedFilePath(db: DB, id: number): string {
    if (!Number.isSafeInteger(id) || id < 1)
        throw new Error("Invalid transfer ID.");
    return path.join(fileTransferStagingDir(db), `${id}.bin`);
}
function discardStaged(db: DB, id: number) {
    const file = stagedFilePath(db, id), folder = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
    if (!folder)
        return;
    if (!folder.isDirectory() || folder.uid !== process.getuid?.()) {
        console.warn("[file-transfer] discard preserved an unrecognized staging folder");
        return;
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (!db.prepare("SELECT 1 FROM file_transfers WHERE id=?").get(id) || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
        console.warn("[file-transfer] discard preserved an unrecognized artifact");
        return;
    }
    fs.unlinkSync(file);
}
export function pruneStaging(db: DB): void {
    const dir = fileTransferStagingDir(db);
    const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!folder)
        return;
    if (!folder.isDirectory() || folder.uid !== process.getuid?.()) {
        console.warn("[file-transfer] cleanup preserved an unrecognized staging folder");
        return;
    }
    let preserved = 0;
    for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        const match = /^([1-9]\d*)\.bin(?:\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.upload)?$/.exec(name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat)
            continue;
        const row = match && Number.isSafeInteger(Number(match[1]))
            ? db.prepare("SELECT state FROM file_transfers WHERE id=?").get(Number(match[1])) as {
                state: string;
            } | undefined : undefined;
        if (!row || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
            preserved++;
            continue;
        }
        const keep = name.endsWith(".upload") ? row.state === "source_claimed" : ["staged", "dest_claimed"].includes(row.state);
        if (!keep)
            fs.unlinkSync(file);
    }
    if (preserved)
        console.warn(`[file-transfer] staging cleanup preserved ${preserved} unrecognized entries`);
}
const log = (row: Pick<Row, "id">, text: string) => console.log(`[file-transfer] #${row.id}: ${text}`);
function notify(db: DB, row: Row, body: string): number | null {
    const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority)
    VALUES('earmark',?,'note','message',?,'normal')`).run(row.requester_handle, body).lastInsertRowid);
    recordMessage(db, id, []);
    try {
        queuePlatformWake(db, id, row.requester_handle);
    }
    catch { }
    db.prepare("UPDATE file_transfers SET notice_message_id=? WHERE id=?").run(id, row.id);
    return id;
}
export function failTransfer(db: DB, id: number, error: string, state: "failed" | "expired" = "failed"): boolean {
    const changed = db.transaction(() => {
        const row = db.prepare(`SELECT * FROM file_transfers WHERE id=? AND state IN ${OPEN}`).get(id) as Row | undefined;
        if (!row)
            return null;
        db.prepare("UPDATE file_transfers SET state=?,error=?,finished_at=?,source_claim=NULL,dest_claim=NULL WHERE id=?").run(state, error.slice(0, 300), now(), id);
        notify(db, row, `File transfer #${id} from ${row.source_machine} to ${row.dest_machine} ${state}: ${error.slice(0, 300)} Details: GET /api/v1/ledger/file-transfers/${id}`);
        return row;
    }).immediate();
    discardStaged(db, id);
    if (changed)
        log(changed, `${state}: ${error.slice(0, 300)}`);
    return !!changed;
}
export function expireFileTransfers(db: DB): void {
    const t = now(), deadline = new Date(Date.now() - CLAIM_DEADLINE_MINUTES * 60000).toISOString();
    for (const row of db.prepare(`SELECT id FROM file_transfers WHERE state IN ${OPEN} AND expires_at < ?`).all(t) as {
        id: number;
    }[])
        failTransfer(db, row.id, "Expired after 24 hours; the staged copy was deleted. Both devices need an updated, running Earmark daemon.", "expired");
    for (const row of db.prepare("SELECT id FROM file_transfers WHERE state='source_claimed' AND source_claimed_at < ?").all(deadline) as {
        id: number;
    }[])
        failTransfer(db, row.id, "The source device claimed this transfer but did not finish within an hour; it is not retried.");
    for (const row of db.prepare("SELECT id FROM file_transfers WHERE state='dest_claimed' AND dest_claimed_at < ?").all(deadline) as {
        id: number;
    }[])
        failTransfer(db, row.id, "The destination device claimed this transfer but did not report within an hour; it is not retried.");
    pruneStaging(db);
}
export function transferView(row: Row) {
    const { source_claim: _s, dest_claim: _d, ...rest } = row;
    return rest;
}
const sameSecret = (a: string | null, b: unknown) => typeof b === "string" && !!a && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export function mountFileTransfers(app: Hono, db: DB, auth: Auth, options: {
    ownDevices: () => string[];
}): void {
    initFileTransfers(db);
    const get = (id: string) => /^\d{1,12}$/.test(id) ? db.prepare("SELECT * FROM file_transfers WHERE id=?").get(Number(id)) as Row | undefined : undefined;
    const ownDevice = (machine: string) => options.ownDevices().includes(machine)
        && !!db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(machine);
    const machineCaller = (c: any) => { const a = auth(c); return a.ok && a.machine ? a.machine : null; };
    const seen = (machine: string) => db.prepare("INSERT INTO file_transfer_devices(machine,protocol,seen_at) VALUES (?,1,?) ON CONFLICT(machine) DO UPDATE SET protocol=1,seen_at=excluded.seen_at").run(machine, now());
    const sourceExcluded = (row: Pick<Row, "source_machine" | "source_path">) => {
        const p = row.source_path;
        return incognitoPath(p) || (p.startsWith("/") && ignoresPath(db, row.source_machine, p));
    };
    app.post("/api/v1/ledger/file-transfers", async (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "A device's machine token is required; transfers are requested by agents on Owner's devices." }, 401);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const allowed = ["from", "session", "source_machine", "source_path", "dest_machine", "dest_name", "sha256", "request_id"];
        if (Object.keys(b).some(k => !allowed.includes(k)))
            return c.json({ error: `Supply only ${allowed.join(", ")}.` }, 400);
        if (!ownDevice(machine))
            return c.json({ error: "File transfers are only for agents on Owner's own devices." }, 403);
        const handle = typeof b.from === "string" ? b.from.toLowerCase() : "";
        const agent = HANDLE.test(handle) && !RESERVED.has(handle)
            ? db.prepare("SELECT handle,machine,session_uuid,external FROM ledger_agents WHERE handle=?").get(handle) as {
                handle: string;
                machine: string;
                session_uuid: string | null;
                external: number;
            } | undefined : undefined;
        if (!agent || agent.external !== 0 || agent.machine !== machine)
            return c.json({ error: "Use your own registered handle on this device (from)." }, 403);
        const session = typeof b.session === "string" ? b.session.toLowerCase() : "";
        if (!UUID.test(session) || !agent.session_uuid || agent.session_uuid.toLowerCase() !== session)
            return c.json({ error: "Send your registered session UUID (session); register your session first if you have not." }, 403);
        if (ignoredSession(db, machine, session))
            return c.json({ error: "This session is excluded from Earmark." }, 403);
        const requestId = b.request_id === undefined ? randomUUID() : String(b.request_id);
        if (!UUID.test(requestId))
            return c.json({ error: "request_id must be a UUID; reuse it when retrying." }, 400);
        const source = String(b.source_machine ?? "").toLowerCase(), dest = String(b.dest_machine ?? "").toLowerCase();
        if (!ownDevice(source) || !ownDevice(dest))
            return c.json({ error: "Choose source_machine and dest_machine from Owner's connected devices." }, 400);
        if (source === dest)
            return c.json({ error: "Choose a different destination device; the file is already on that device." }, 400);
        let sourcePath: string;
        try {
            sourcePath = sourcePathSyntax(b.source_path);
        }
        catch (e) {
            return c.json({ error: (e as Error).message }, 400);
        }
        const rel = homeRelative(sourcePath);
        if (rel !== null && deniedRelative(rel))
            return c.json({ error: "That path is on the fixed deny list (credentials, keys, browser profiles, Earmark's own files)." }, 403);
        let destName: string;
        try {
            destName = safeDestName(b.dest_name ?? path.posix.basename(sourcePath));
        }
        catch (e) {
            return c.json({ error: (e as Error).message }, 400);
        }
        const expected = b.sha256 === undefined || b.sha256 === null ? null : String(b.sha256).toLowerCase();
        if (expected !== null && !SHA256.test(expected))
            return c.json({ error: "sha256 must be 64 hex characters." }, 400);
        if (sourceExcluded({ source_machine: source, source_path: sourcePath }))
            return c.json({ error: "That path is in a folder excluded from Earmark." }, 403);
        for (const device of [source, dest])
            if (!db.prepare("SELECT 1 FROM file_transfer_devices WHERE machine=?").get(device))
                return c.json({ error: `Earmark on ${device} does not support file transfers yet; ask Resident to update it, then try again.` }, 409);
        const result = db.transaction(() => {
            const previous = db.prepare("SELECT * FROM file_transfers WHERE requester_handle=? AND request_id=?").get(agent.handle, requestId) as Row | undefined;
            if (previous) {
                const same = previous.source_machine === source && previous.source_path === sourcePath && previous.dest_machine === dest
                    && previous.dest_name === destName && previous.expected_sha256 === expected;
                return same ? { status: 200 as const, row: previous, reused: true } : { status: 409 as const, error: "That request_id was already used for a different transfer." };
            }
            const open = (db.prepare(`SELECT COUNT(*) n FROM file_transfers WHERE requester_handle=? AND state IN ${OPEN}`).get(agent.handle) as {
                n: number;
            }).n;
            if (open >= MAX_OPEN_PER_REQUESTER)
                return { status: 429 as const, error: `You already have ${open} open transfers; wait for one to finish.` };
            const t = now(), expires = new Date(Date.now() + 24 * 3600000).toISOString();
            const id = Number(db.prepare(`INSERT INTO file_transfers(request_id,requester_handle,requester_session,requester_machine,source_machine,source_path,
        dest_machine,dest_name,expected_sha256,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
                .run(requestId, agent.handle, session, machine, source, sourcePath, dest, destName, expected, t, expires).lastInsertRowid);
            return { status: 200 as const, row: db.prepare("SELECT * FROM file_transfers WHERE id=?").get(id) as Row, reused: false };
        }).immediate();
        if ("error" in result)
            return c.json({ error: result.error }, result.status);
        if (!result.reused)
            log(result.row, `requested by @${agent.handle} (session ${session}) on ${machine}: ${source}:${sourcePath} → ${dest} as ${destName}`);
        return c.json({ ok: true, id: result.row.id, reused: result.reused, transfer: transferView(result.row) });
    });
    app.get("/api/v1/ledger/file-transfers/claims", (c) => {
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        const role = c.req.query("role");
        if (role !== "source" && role !== "dest")
            return c.json({ error: "role must be source or dest." }, 400);
        seen(machine);
        expireFileTransfers(db);
        if (!ownDevice(machine))
            return c.json([]);
        const claim = randomBytes(24).toString("hex"), t = now();
        const claimed = db.transaction(() => {
            const row = (role === "source"
                ? db.prepare("SELECT * FROM file_transfers WHERE source_machine=? AND state='pending' ORDER BY id LIMIT 1")
                : db.prepare("SELECT * FROM file_transfers WHERE dest_machine=? AND state='staged' ORDER BY id LIMIT 1")).get(machine) as Row | undefined;
            if (!row)
                return null;
            const changes = role === "source"
                ? db.prepare("UPDATE file_transfers SET state='source_claimed',source_claim=?,source_claimed_at=? WHERE id=? AND state='pending'").run(claim, t, row.id).changes
                : db.prepare("UPDATE file_transfers SET state='dest_claimed',dest_claim=?,dest_claimed_at=? WHERE id=? AND state='staged'").run(claim, t, row.id).changes;
            return changes === 1 ? row : null;
        }).immediate();
        if (!claimed)
            return c.json([]);
        log(claimed, `${role} claimed by ${machine}`);
        if (role === "source") {
            if (sourceExcluded(claimed)) {
                failTransfer(db, claimed.id, "That path is in a folder excluded from Earmark.");
                return c.json([]);
            }
            return c.json([{ id: claimed.id, claim, source_path: claimed.source_path, sha256: claimed.expected_sha256, max_bytes: FILE_TRANSFER_MAX_BYTES,
                    ignored_folders: ignoredFolders(db, machine).map(r => r.path) }]);
        }
        return c.json([{ id: claimed.id, claim, dest_name: claimed.dest_name, size: claimed.size, sha256: claimed.sha256 }]);
    });
    app.put("/api/v1/ledger/file-transfers/:id/content", async (c) => {
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown transfer" }, 404);
        if (row.source_machine !== machine)
            return c.json({ error: "Only the source device may upload this file." }, 403);
        if (row.state !== "source_claimed" || !sameSecret(row.source_claim, c.req.header("x-earmark-claim")))
            return c.json({ error: "This transfer does not accept an upload." }, 409);
        const declared = String(c.req.header("x-earmark-sha256") ?? "").toLowerCase();
        const length = Number(c.req.header("content-length"));
        if (!SHA256.test(declared) || !Number.isSafeInteger(length) || length < 0)
            return c.json({ error: "Send content-length and x-earmark-sha256." }, 400);
        if (length > FILE_TRANSFER_MAX_BYTES) {
            failTransfer(db, row.id, "The file is larger than the 200 MB limit.");
            return c.json({ error: "Too large" }, 413);
        }
        if (row.expected_sha256 && row.expected_sha256 !== declared) {
            failTransfer(db, row.id, "The file's SHA-256 does not match the one requested.");
            return c.json({ error: "Hash mismatch" }, 409);
        }
        const incoming = c.req.raw.body ?? (length === 0 ? new Blob([]).stream() : null);
        if (!incoming)
            return c.json({ error: "File content required" }, 400);
        const destination = stagedFilePath(db, row.id), partial = `${destination}.${randomUUID()}.upload`;
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        const hash = createHash("sha256");
        let bytes = 0;
        const meter = new Transform({ transform(chunk: Buffer, _e, done) {
                bytes += chunk.length;
                if (bytes > length || bytes > FILE_TRANSFER_MAX_BYTES)
                    return done(new Error("oversize"));
                hash.update(chunk);
                done(null, chunk);
            } });
        try {
            await pipeline(Readable.fromWeb(incoming as any), meter, fs.createWriteStream(partial, { flags: "wx", mode: 0o600 }));
            const digest = hash.digest("hex");
            if (bytes !== length || digest !== declared) {
                failTransfer(db, row.id, "The upload arrived incomplete or did not match its SHA-256.");
                return c.json({ error: "Hash mismatch" }, 409);
            }
            expireFileTransfers(db);
            const staged = db.transaction(() => {
                const current = get(String(row.id));
                if (!current || current.state !== "source_claimed" || current.source_claim !== row.source_claim || sourceExcluded(current))
                    return false;
                fs.renameSync(partial, destination);
                db.prepare("UPDATE file_transfers SET state='staged',size=?,sha256=?,staged_at=?,source_claim=NULL WHERE id=?").run(bytes, digest, now(), row.id);
                return true;
            }).immediate();
            if (!staged) {
                discardStaged(db, row.id);
                return c.json({ error: "Transfer no longer available" }, 409);
            }
            log(row, `staged ${bytes} bytes, sha256 ${digest}`);
            return c.json({ ok: true, size: bytes, sha256: digest });
        }
        catch (error) {
            const full = (error as NodeJS.ErrnoException).code === "ENOSPC";
            failTransfer(db, row.id, full ? "The hub ran out of disk space while staging this file." : (error as Error).message === "oversize" ? "The upload was larger than declared or than the 200 MB limit." : "The upload was interrupted.");
            return c.json({ error: full ? "Hub disk full" : "Invalid or interrupted upload" }, full ? 507 : 400);
        }
        finally {
            fs.rmSync(partial, { force: true });
        }
    });
    app.get("/api/v1/ledger/file-transfers/:id/content", (c) => {
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        expireFileTransfers(db);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown transfer" }, 404);
        if (row.dest_machine !== machine)
            return c.json({ error: "Only the destination device may download this file." }, 403);
        const file = stagedFilePath(db, row.id);
        if (row.state !== "dest_claimed" || !sameSecret(row.dest_claim, c.req.header("x-earmark-claim")) || !fs.existsSync(file))
            return c.json({ error: "This file is not available." }, 409);
        c.header("Cache-Control", "no-store");
        c.header("Content-Type", "application/octet-stream");
        c.header("Content-Length", String(fs.statSync(file).size));
        return c.body(Readable.toWeb(fs.createReadStream(file)) as ReadableStream);
    });
    app.post("/api/v1/ledger/file-transfers/:id/delivered", async (c) => {
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown transfer" }, 404);
        if (row.dest_machine !== machine)
            return c.json({ error: "Only the destination device may report delivery." }, 403);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const dest = typeof b?.path === "string" ? b.path : "";
        if (row.state === "done" && row.dest_path === dest)
            return c.json({ ok: true });
        if (row.state !== "dest_claimed" || !sameSecret(row.dest_claim, b?.claim))
            return c.json({ error: "This transfer is not awaiting delivery." }, 409);
        const suffix = `/.earmark-private/inbox/${row.id}/${row.dest_name}`;
        if (!dest.startsWith("/") || !dest.endsWith(suffix) || dest.length > 2048 || /[\x00-\x1f]/.test(dest) || path.posix.normalize(dest) !== dest)
            return c.json({ error: "Report the inbox path the file was saved to." }, 400);
        if (String(b.sha256 ?? "").toLowerCase() !== row.sha256 || b.size !== row.size) {
            failTransfer(db, row.id, "The destination's copy did not match the staged SHA-256; it was discarded.");
            return c.json({ error: "Hash mismatch" }, 409);
        }
        const done = db.transaction(() => {
            const changes = db.prepare("UPDATE file_transfers SET state='done',dest_path=?,finished_at=?,dest_claim=NULL WHERE id=? AND state='dest_claimed'").run(dest, now(), row.id).changes;
            if (changes !== 1)
                return false;
            notify(db, row, `File transfer #${row.id} done: saved on ${row.dest_machine} in ~/.earmark-private/inbox/${row.id}/ (${row.size} bytes, sha256 ${row.sha256}). Check the hash before you use it. Details: GET /api/v1/ledger/file-transfers/${row.id}`);
            return true;
        }).immediate();
        discardStaged(db, row.id);
        if (!done)
            return c.json({ error: "This transfer is not awaiting delivery." }, 409);
        log(row, `delivered to ${machine}:${dest}`);
        return c.json({ ok: true });
    });
    app.post("/api/v1/ledger/file-transfers/:id/error", async (c) => {
        const machine = machineCaller(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown transfer" }, 404);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const mine = (row.state === "source_claimed" && row.source_machine === machine && sameSecret(row.source_claim, b?.claim))
            || (row.state === "dest_claimed" && row.dest_machine === machine && sameSecret(row.dest_claim, b?.claim));
        if (!mine)
            return c.json({ error: "Not your claimed transfer." }, 403);
        failTransfer(db, row.id, String(b.error || "The device could not complete this transfer.").replace(/[\x00-\x1f\x7f]/g, " "));
        return c.json({ ok: true });
    });
    app.get("/api/v1/ledger/file-transfers/:id", (c) => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        expireFileTransfers(db);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown transfer" }, 404);
        if (caller.machine && ![row.requester_machine, row.source_machine, row.dest_machine].includes(caller.machine))
            return c.json({ error: "Not a device on this transfer." }, 403);
        return c.json(transferView(row));
    });
}
