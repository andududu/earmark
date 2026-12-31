import type { Hono } from "hono";
import type { DB } from "./db.js";
import { folderPath, ignoresPath, ignoredSession } from "./ignore.js";
import { RESIDENT_SESSION, UUID } from "./tmux-runtime.js";
import { suggestAgentName, takenAgentNames } from "./agent-names.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { unpackCodex, unpackClaude } from "./copy-archive.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import { copyArchivePath, discardCopyArchive, pruneCopyArchives } from "./copy-store.js";
type Copy = {
    launch_id: number;
    request_id: string;
    source_machine: string;
    source_uuid: string;
    source_cwd: string;
    state: string;
    payload: Buffer | null;
    machine: string;
    harness: string;
    cwd: string;
    agent_name: string;
    resume_uuid: string | null;
    status: string;
};
const CLAUDE_COPY_PROTOCOL = 3;
const copyProtocol = (harness: string) => harness === "claude-code" ? CLAUDE_COPY_PROTOCOL : 2;
export function mountSessionCopies(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}) {
    const uploading = new Set<number>();
    const get = (id: string) => db.prepare(`SELECT c.*,l.machine,l.harness,l.cwd,l.agent_name,l.resume_uuid,l.status FROM session_copies c JOIN launches l ON l.id=c.launch_id WHERE c.launch_id=?`).get(id) as Copy | undefined;
    const fail = (id: number, error: string) => db.transaction(() => {
        discardCopyArchive(db, id);
        db.prepare("UPDATE session_copies SET state='failed',payload=NULL WHERE launch_id=?").run(id);
        db.prepare("UPDATE launches SET status='failed',error=?,done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status IN ('pending','claimed')").run(error, id);
    })();
    const expire = () => {
        pruneCopyArchives(db);
        const expired = db.prepare("SELECT launch_id FROM session_copies WHERE state IN ('exporting','ready') AND expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')").all() as {
            launch_id: number;
        }[];
        for (const row of expired)
            fail(row.launch_id, "Conversation copy expired after 24 hours. Both devices need the updated Earmark daemon; try again when they are online.");
    };
    const resident = (machine: string, harness: string, uuid: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get() &&
        !!db.prepare("SELECT 1 FROM resident_profile WHERE machine=? AND harness=? AND session_uuid=?").get(machine, harness, uuid);
    const residentRefusal = () => ({ error: `Resident is supervised in ${RESIDENT_SESSION}. Use Resident's Resume or Retry control.` });
    const ownsSource = (c: any, caller: {
        machine: string | null;
    }, b: any, source: {
        machine: string;
        harness: string;
        session_uuid: string;
    }) => {
        if (!caller.machine)
            return true;
        const residentSession = c.req.header("x-earmark-resident-session"), secret = c.req.header(RESIDENT_SECRET_HEADER);
        if (residentSession || secret) {
            const p = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
                ? db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined : undefined;
            return !!p && p.machine === caller.machine && !!p.session_uuid && residentSession === p.session_uuid &&
                !ignoredSession(db, p.machine, p.session_uuid) && residentSecretAllows(db, p, secret, true);
        }
        const from = typeof b.from === "string" ? b.from.trim().toLowerCase() : "";
        const session = typeof b.session === "string" ? b.session : "";
        return UUID.test(session) && caller.machine === source.machine && session.toLowerCase() === String(source.session_uuid).toLowerCase() &&
            !!db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND machine=? AND lower(session_uuid)=lower(?) AND external=0 AND (harness=? OR harness IS NULL)")
                .get(from, caller.machine, session, source.harness);
    };
    const ownRefusal = () => ({ error: "Copy only your own registered session, with your from handle and session UUID. Ask that agent to copy itself, or revive it." });
    const permitted = (row: Copy) => !resident(row.source_machine, row.harness, row.source_uuid) && !ignoresPath(db, row.source_machine, row.source_cwd) && !ignoredSession(db, row.source_machine, row.source_uuid) && !ignoresPath(db, row.machine, row.cwd);
    app.post("/api/v1/ledger/session-copies", async (c) => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        const b = await c.req.json();
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        if (!UUID.test(b.request_id || ""))
            return c.json({ error: "A request UUID is required; reuse it when retrying." }, 400);
        const previous = db.prepare("SELECT launch_id FROM session_copies WHERE request_id=?").get(b.request_id) as {
            launch_id: number;
        } | undefined;
        if (previous) {
            const original = get(String(previous.launch_id));
            if (original && resident(original.source_machine, original.harness, original.source_uuid))
                return c.json(residentRefusal(), 409);
            if (!original || !ownsSource(c, caller, b, { machine: original.source_machine, harness: original.harness, session_uuid: original.source_uuid }))
                return c.json(ownRefusal(), 403);
            return c.json({ ok: true, id: previous.launch_id });
        }
        const source = db.prepare("SELECT s.*,m.name machine FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=?").get(String(b.session_id || "")) as any;
        if (!source)
            return c.json({ error: "Saved session not found." }, 404);
        if (resident(source.machine, source.harness, source.session_uuid))
            return c.json(residentRefusal(), 409);
        if (!ownsSource(c, caller, b, source))
            return c.json(ownRefusal(), 403);
        if (!["codex", "claude-code"].includes(source.harness) || !UUID.test(source.session_uuid))
            return c.json({ error: "Duplicate to device supports saved Codex and Claude Code conversations only." }, 400);
        const machine = String(b.machine || "").toLowerCase();
        if (!db.prepare("SELECT 1 FROM machines WHERE name=? AND token_hash IS NOT NULL").get(machine))
            return c.json({ error: "Choose a connected Earmark device." }, 400);
        if (machine === source.machine)
            return c.json({ error: "Choose a different device." }, 400);
        for (const device of [source.machine, machine]) {
            const capability = db.prepare("SELECT copy_protocol FROM machines WHERE name=?").get(device) as {
                copy_protocol: number;
            };
            if (capability.copy_protocol < copyProtocol(source.harness))
                return c.json({ error: `Update Earmark on ${device} for streaming ${source.harness === "claude-code" ? "Claude Code " : ""}conversation copies, wait a few seconds for it to reconnect, then try again.` }, 400);
        }
        let cwd: string;
        try {
            cwd = folderPath(b.cwd);
        }
        catch {
            return c.json({ error: "Choose an existing absolute folder on the destination device." }, 400);
        }
        if (!source.cwd || ignoresPath(db, source.machine, source.cwd) || ignoredSession(db, source.machine, source.session_uuid) || ignoresPath(db, machine, cwd))
            return c.json({ error: "A source or destination folder is excluded from Earmark." }, 400);
        const noPrompt = b.no_prompt !== false;
        const prompt = noPrompt ? "" : typeof b.prompt === "string" ? b.prompt.trim() : "";
        if (!noPrompt && (!prompt || prompt.length > 4000))
            return c.json({ error: "Use a prompt of 1–4000 characters or select No prompt." }, 400);
        const result = db.transaction(() => {
            const taken = takenAgentNames(db);
            const name = typeof b.name === "string" ? b.name.trim() : "";
            if (name && (!/^[A-Za-z][A-Za-z0-9 -]{0,39}$/.test(name) || ["human", "siteowner", "earmark", "all"].includes(name.toLowerCase()) || taken.some((n) => n.toLowerCase() === name.toLowerCase())))
                return { error: "Choose a new available agent name (letters, numbers, spaces or hyphens)." };
            const agentName = name || suggestAgentName(taken);
            const launch = db.prepare(`INSERT INTO launches(machine,harness,cwd,prompt,requested_by,agent_name,no_prompt,executor_version,copy_source_uuid)
        VALUES (?,?,?,?,?,?,?,6,?)`).run(machine, source.harness, cwd, prompt, caller.machine || "dashboard", agentName, noPrompt ? 1 : 0, source.session_uuid);
            const id = Number(launch.lastInsertRowid);
            db.prepare(`INSERT INTO session_copies(launch_id,request_id,source_machine,source_uuid,source_cwd,expires_at)
        VALUES (?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now','+24 hours'))`).run(id, b.request_id, source.machine, source.session_uuid, source.cwd);
            return { ok: true, id, agent_name: agentName };
        }).immediate();
        return c.json(result, "error" in result ? 400 : 200);
    });
    app.get("/api/v1/ledger/session-copies/exports", (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const format = ({ "2": 2, "3": CLAUDE_COPY_PROTOCOL } as Record<string, number>)[c.req.query("format") ?? ""] ?? 0;
        db.prepare("UPDATE machines SET copy_protocol=? WHERE name=?").run(format, caller.machine);
        expire();
        const rows = db.prepare(`SELECT c.launch_id,c.source_uuid,l.harness FROM session_copies c JOIN launches l ON l.id=c.launch_id
      WHERE c.source_machine=? AND c.state='exporting' AND l.status='pending' ORDER BY c.launch_id LIMIT 1`).all(caller.machine) as {
            launch_id: number;
            source_uuid: string;
            harness: string;
        }[];
        const ordinary = rows.filter((row) => !resident(caller.machine!, row.harness, row.source_uuid));
        for (const row of rows)
            if (!ordinary.includes(row))
                fail(row.launch_id, residentRefusal().error);
        const supported = ordinary.filter((row) => format >= copyProtocol(row.harness));
        for (const row of ordinary)
            if (!supported.includes(row))
                fail(row.launch_id, "Update Earmark on the source device to copy this conversation, then try again.");
        return c.json(supported);
    });
    app.put("/api/v1/ledger/session-copies/:id/history", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown copy" }, 404);
        if (row.source_machine !== caller.machine)
            return c.json({ error: "Only the source device may export this conversation." }, 403);
        if (!permitted(row)) {
            fail(row.launch_id, "Conversation folder is excluded.");
            return c.json({ error: "Excluded folder" }, 403);
        }
        if (row.state !== "exporting" || row.status !== "pending")
            return c.json({ error: "Copy no longer accepts a snapshot." }, 409);
        if (uploading.has(row.launch_id))
            return c.json({ error: "This conversation is already uploading." }, 409);
        if (!c.req.raw.body)
            return c.json({ error: "Snapshot required" }, 400);
        const destination = copyArchivePath(db, row.launch_id), temporary = destination + "." + randomUUID() + ".upload";
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        uploading.add(row.launch_id);
        try {
            await pipeline(Readable.fromWeb(c.req.raw.body as any), fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
            if (row.harness === "claude-code")
                await unpackClaude(fs.createReadStream(temporary), row.source_uuid);
            else
                await unpackCodex(fs.createReadStream(temporary), row.source_uuid);
            expire();
            const current = get(c.req.param("id"));
            if (!current || current.state !== "exporting" || current.status !== "pending" || !permitted(current))
                return c.json({ error: "Copy no longer available" }, 409);
            fs.renameSync(temporary, destination);
            try {
                db.prepare("UPDATE session_copies SET payload=NULL,state='ready' WHERE launch_id=?").run(row.launch_id);
            }
            catch (error) {
                discardCopyArchive(db, row.launch_id);
                throw error;
            }
            return c.json({ ok: true });
        }
        catch (error) {
            const full = (error as NodeJS.ErrnoException).code === "ENOSPC";
            return c.json({ error: full ? "The hub ran out of disk space while staging this conversation." : "Invalid or interrupted conversation transfer." }, full ? 507 : 400);
        }
        finally {
            uploading.delete(row.launch_id);
            fs.rmSync(temporary, { force: true });
        }
    });
    app.get("/api/v1/ledger/session-copies/:id/history", (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        expire();
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown copy" }, 404);
        if (row.machine !== caller.machine)
            return c.json({ error: "Only the destination device may import this conversation." }, 403);
        const file = copyArchivePath(db, row.launch_id);
        if (!permitted(row) || row.state !== "ready" || row.status !== "claimed" || !fs.existsSync(file))
            return c.json({ error: "Conversation snapshot no longer available." }, 409);
        const capability = db.prepare("SELECT copy_protocol FROM machines WHERE name=?").get(row.machine) as {
            copy_protocol: number;
        };
        if (row.harness === "claude-code" && capability.copy_protocol < CLAUDE_COPY_PROTOCOL) {
            fail(row.launch_id, "Update Earmark on the destination device to copy this conversation, then try again.");
            return c.json({ error: "Update Earmark on this device." }, 409);
        }
        c.header("Cache-Control", "no-store");
        c.header("Content-Type", "application/gzip");
        c.header("Content-Length", String(fs.statSync(file).size));
        return c.body(Readable.toWeb(fs.createReadStream(file)) as ReadableStream);
    });
    app.post("/api/v1/ledger/session-copies/:id/imported", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown copy" }, 404);
        if (row.machine !== caller.machine)
            return c.json({ error: "Only the destination device may import this conversation." }, 403);
        const b = await c.req.json();
        if (!UUID.test(b.uuid || "") || b.uuid === row.source_uuid || !Number.isSafeInteger(b.event_count) || b.event_count < 0)
            return c.json({ error: "A distinct native session UUID and usage boundary are required." }, 400);
        const until = row.harness === "claude-code" ? b.history_until : null;
        if (row.harness === "claude-code" && until !== null && (typeof until !== "string" || !Number.isFinite(Date.parse(until)) || new Date(until).toISOString() !== until))
            return c.json({ error: "history_until must be an ISO timestamp or null." }, 400);
        if (row.state === "imported" && row.resume_uuid === b.uuid)
            return c.json({ ok: true });
        if (row.state !== "ready" || row.status !== "claimed" || !permitted(row))
            return c.json({ error: "Copy no longer available" }, 409);
        if (db.prepare("SELECT 1 FROM ledger_agents WHERE session_uuid=? UNION ALL SELECT 1 FROM session_imports WHERE session_uuid=?").get(b.uuid, b.uuid))
            return c.json({ error: "This session identity is already in use." }, 409);
        db.transaction(() => {
            db.prepare("INSERT INTO session_imports(machine,session_uuid,event_count,history_until) VALUES (?,?,?,?)").run(row.machine, b.uuid, b.event_count, until);
            if (row.harness === "claude-code") {
                if (until)
                    db.prepare(`DELETE FROM events WHERE session_id=(SELECT id || ':claude-code:' || ? FROM machines WHERE name=?) AND ts<=?`).run(b.uuid, row.machine, until);
            }
            else
                db.prepare(`DELETE FROM events WHERE session_id=(SELECT id || ':codex:' || ? FROM machines WHERE name=?)
        AND CAST(substr(key,instr(key,?) + length(?)) AS INTEGER)<=?`).run(b.uuid, row.machine, b.uuid + ":", b.uuid + ":", b.event_count);
            db.prepare("UPDATE session_copies SET state='imported',payload=NULL WHERE launch_id=?").run(row.launch_id);
            db.prepare("UPDATE launches SET resume_uuid=? WHERE id=?").run(b.uuid, row.launch_id);
            const base = row.agent_name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "");
            const handle = db.prepare("SELECT 1 FROM ledger_agents WHERE handle=?").get(base) ? `${base}-${row.launch_id}` : base;
            db.prepare(`INSERT INTO ledger_agents(handle,display_name,machine,harness,session_uuid,purpose,last_seen)
        VALUES (?,?,?,?,?,? ,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(handle, row.agent_name, row.machine, row.harness, b.uuid, `Copied conversation from ${row.source_machine}; waiting for a task.`);
        }).immediate();
        discardCopyArchive(db, row.launch_id);
        return c.json({ ok: true });
    });
    app.post("/api/v1/ledger/session-copies/:id/error", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const row = get(c.req.param("id"));
        if (!row)
            return c.json({ error: "Unknown copy" }, 404);
        if (row.source_machine !== caller.machine || row.state !== "exporting")
            return c.json({ error: "Not your pending export" }, 403);
        const b = await c.req.json();
        fail(row.launch_id, String(b.error || "Conversation export failed.").slice(0, 300));
        return c.json({ ok: true });
    });
}
