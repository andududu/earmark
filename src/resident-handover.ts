import { residentStatePaths, ensureResidentStateDirectory, defaultResidentStateRoot, writePrivateResidentRecord } from "../scripts/resident-state.mjs";
import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { recordMessage } from "./team-space.js";
import { ignoredSession, ignoresPath } from "./ignore.js";
import { pendingWake } from "./resident-wake.js";
import { pendingActiveSteer } from "./resident-active-steering.js";
import { pairOwnsInputRoute } from "./resident-input-state.js";
import { residentRequestRevision } from "./resident-replies.js";
import { TmuxRuntime, readCodexComposer } from "./tmux-runtime.js";
import { savedIdle, wakeTranscriptFile } from "./runtime.js";
import { launchPaneSession, reportedPanes } from "./launch-parents.js";
import { sessionProcesses, processInPane } from "./session-process.js";
import { readCodexActiveTurn } from "./resident-steering.js";
import { ownerBrowserSession, verifiedBrowserOrigin, sameBrowserOrigin, validBrowserCsrf, type BrowserOriginPolicy } from "./browser-security.js";
import { checkResidentSecret, issueResidentSecret } from "./resident-secret.js";
type Row = Record<string, any>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const OPEN = ["prepared", "acknowledged", "fenced"];
export const HANDOVER_TTL_MS = 30 * 60000;
export const HANDOVER_SETTLE_MS = 60000;
export const HANDOVER_NONCE_FILE = "handover.json";
const stateDirectories = new WeakMap<DB, string>();
export const handoverNonceFile = (db: DB, cwd: string): string => residentStatePaths(cwd, stateDirectories.get(db) ?? defaultResidentStateRoot()).handover;
export type HandoverSource = {
    handle: string;
    session_uuid: string;
    launch_id: number;
    harness: string;
};
export type HandoverTarget = {
    handle: string;
    session_uuid: string;
    launch_id: number;
    pane_id: string;
    harness: string;
    model: string | null;
    reasoning_effort: string | null;
    cwd: string;
    machine: string;
};
export type Verdict = {
    ok: true;
    detail?: Row;
} | {
    ok: false;
    reason: string;
};
export interface HandoverProbes {
    sourceIdle(p: ResidentProfile, since?: string | null): Verdict;
    targetLive(t: HandoverTarget): Verdict;
}
export function ensureHandoverSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_handovers (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('prepared','acknowledged','fenced','committed','aborted','expired')),
    source_json TEXT NOT NULL, target_json TEXT NOT NULL,
    profile_fingerprint TEXT NOT NULL, snapshot_json TEXT NOT NULL, packet_sha256 TEXT NOT NULL,
    nonce_hash TEXT NOT NULL, acknowledged_at TEXT, fenced_at TEXT, ended_at TEXT, end_reason TEXT,
    receipt_json TEXT, expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
  CREATE UNIQUE INDEX IF NOT EXISTS resident_handovers_one_open
    ON resident_handovers((state IN ('prepared','acknowledged','fenced'))) WHERE state IN ('prepared','acknowledged','fenced');`);
    const columns = db.prepare("PRAGMA table_info(resident_handovers)").all() as Row[];
    for (const [name, type] of [["adopted_at", "INTEGER"], ["ready_at", "INTEGER"], ["ready_secret_state", "TEXT"]])
        if (!columns.some(c => c.name === name))
            db.exec(`ALTER TABLE resident_handovers ADD COLUMN ${name} ${type}`);
}
const secretRecord = (db: DB): string | null => (db.prepare("SELECT v FROM meta WHERE k='resident_session_secret:v1'").get() as Row | undefined)?.v ?? null;
const bindingSecretState = (db: DB) => sha(secretRecord(db) ?? "");
const recoveryKey = (id: string) => `resident_handover_recovery:${id}`;
function recoveryRecord(db: DB, id: string): Row | null {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(recoveryKey(id)) as Row | undefined)?.v ?? "null");
    }
    catch {
        return null;
    }
}
export function handoverTargetReady(db: DB, h: Row): boolean {
    return h.ready_at != null && typeof h.ready_secret_state === "string" && h.ready_secret_state === bindingSecretState(db);
}
const BINDING_FIELDS = ["enabled", "handle", "name", "machine", "harness", "model", "reasoning_effort", "cwd", "session_uuid",
    "launch_id", "launch_bind_nonce_hash", "takeover_handle", "telegram_enabled", "telegram_token_file", "telegram_user_id", "telegram_chat_id"] as const;
export function profileFingerprint(p: ResidentProfile): string {
    return sha(JSON.stringify(BINDING_FIELDS.map(k => [k, (p as any)[k] ?? null])));
}
const table = (db: DB, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
export function carriedRows(db: DB, sourceSession: string): Row {
    const store = new ResidentStore(db);
    return {
        pending_requests: store.pendingRequests(100000).map(r => ({ id: r.id, source: r.source, status: r.status,
            ledger_message_id: r.ledger_message_id, revision: residentRequestRevision(r) })),
        open_outbox: table(db, "resident_outbox") ? db.prepare(`SELECT * FROM resident_outbox
      WHERE status IN ('pending','sending','uncertain') ORDER BY id`).all() : [],
        isolated_native: db.prepare(`SELECT k,v FROM meta WHERE substr(k,1,length('resident_native_isolated:'))='resident_native_isolated:' ORDER BY k`).all(),
        unhandled_dispatches: table(db, "resident_dispatch_receipts") ? db.prepare(`SELECT * FROM resident_dispatch_receipts
      WHERE session_uuid=? AND handled_at IS NULL ORDER BY created_at,id`).all(sourceSession) : [],
    };
}
export function openHandover(db: DB, now = Date.now()): Row | undefined {
    ensureHandoverSchema(db);
    expireHandovers(db, now);
    return db.prepare("SELECT * FROM resident_handovers WHERE state IN ('prepared','acknowledged','fenced')").get() as Row | undefined;
}
export function expireHandovers(db: DB, now = Date.now()): void {
    if (!table(db, "resident_handovers"))
        return;
    db.prepare(`UPDATE resident_handovers SET state='expired',ended_at=?,end_reason='expired'
    WHERE state IN ('prepared','acknowledged','fenced') AND expires_at<=?`).run(new Date(now).toISOString(), now);
}
export function residentHandoverFenced(db: DB, now = Date.now()): boolean {
    try {
        return openHandover(db, now)?.state === "fenced";
    }
    catch {
        return true;
    }
}
export function retiredResidentHandle(db: DB, handle: string): {
    successor: string;
    handover: string;
} | null {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(`ledger_retired_handle:${handle}`) as Row | undefined)?.v ?? "null");
    }
    catch {
        return null;
    }
}
export class HandoverError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 409) { super(message); }
}
function parseTarget(b: any, defaultMachine: string): HandoverTarget {
    const t = b?.target;
    if (t?.machine !== undefined && (typeof t.machine !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(t.machine)))
        throw new HandoverError("Name the target machine by its registered name.", 400);
    if (!t || typeof t !== "object" || !HANDLE.test(t.handle ?? "") || !UUID.test(t.session_uuid ?? "") || !Number.isSafeInteger(t.launch_id) ||
        !/^%\d+$/.test(t.pane_id ?? "") || !["codex", "claude-code", "antigravity"].includes(t.harness) || typeof t.cwd !== "string" || !path.isAbsolute(t.cwd) ||
        (t.model !== null && (typeof t.model !== "string" || !/^[A-Za-z0-9._\/:-]{1,64}(?:\[[A-Za-z0-9]{1,8}\])?$/.test(t.model))) ||
        (t.reasoning_effort !== null && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(t.reasoning_effort)))
        throw new HandoverError("Name the exact target handle, session, launch, pane, harness, model, effort and workspace.", 400);
    return { handle: t.handle, session_uuid: t.session_uuid.toLowerCase(), launch_id: t.launch_id, pane_id: t.pane_id, harness: t.harness,
        model: t.model, reasoning_effort: t.reasoning_effort, cwd: path.resolve(t.cwd), machine: (t.machine ?? defaultMachine).toLowerCase() };
}
function targetRecorded(db: DB, p: ResidentProfile, t: HandoverTarget, hubMachine: string): void {
    const cross = t.machine !== p.machine.toLowerCase();
    if (cross && (t.machine !== hubMachine.toLowerCase() || p.machine.toLowerCase() === hubMachine.toLowerCase()))
        throw new HandoverError("A cross-machine handover can only move Resident onto this hub's own machine.");
    if (t.session_uuid === p.session_uuid)
        throw new HandoverError("The target is already Resident's bound session.");
    if (t.handle === p.handle || ["human", "earmark", "all"].includes(t.handle))
        throw new HandoverError("The target must be a separate registered agent.");
    const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(t.handle) as Row | undefined;
    if (!agent || agent.session_uuid !== t.session_uuid || agent.machine !== t.machine || agent.harness !== t.harness || agent.external !== 0)
        throw new HandoverError("The target handle is not registered to that exact session on this machine.");
    const others = db.prepare("SELECT handle FROM ledger_agents WHERE session_uuid=? AND handle!=?").all(t.session_uuid, t.handle) as Row[];
    if (others.length)
        throw new HandoverError("The target session also belongs to another agent.");
    if (ignoredSession(db, t.machine, t.session_uuid) || ignoresPath(db, t.machine, t.cwd))
        throw new HandoverError("The target session or workspace is excluded from Earmark.");
    const launch = db.prepare("SELECT * FROM launches WHERE id=?").get(t.launch_id) as Row | undefined;
    if (!launch || launch.machine !== t.machine || launch.harness !== t.harness || launch.cwd !== t.cwd || launch.status !== "launched" ||
        launch.tmux_pane_id !== t.pane_id || (launch.model ?? null) !== t.model || (launch.reasoning_effort ?? null) !== t.reasoning_effort)
        throw new HandoverError("The target launch does not match the named harness, model, effort, workspace and pane.");
    const saved = db.prepare(`SELECT s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE m.name=? AND s.harness=? AND s.session_uuid=?`)
        .all(t.machine, t.harness, t.session_uuid) as Row[];
    if (saved.length !== 1 || saved[0].cwd !== t.cwd)
        throw new HandoverError("The target conversation is not recorded once in that workspace.");
    if (t.harness === "antigravity" ? launchPaneSession(reportedPanes(db, t.machine), launch as any) !== t.session_uuid : (() => {
        const runtime = db.prepare("SELECT * FROM session_runtime WHERE machine=? AND harness=? AND session_uuid=?").get(t.machine, t.harness, t.session_uuid) as Row | undefined;
        return !runtime || !(Date.parse(runtime.updated_at) >= Date.parse(launch.created_at));
    })())
        throw new HandoverError("The target has no runtime identity report since its launch.");
    if (!cross && handoverNonceFile(db, t.cwd) === handoverNonceFile(db, p.cwd))
        throw new HandoverError("The target needs its own workspace.");
}
function sourceMatches(p: ResidentProfile, s: any): void {
    if (!s || s.handle !== p.handle || s.session_uuid !== p.session_uuid || s.launch_id !== p.launch_id || s.harness !== p.harness)
        throw new HandoverError("The named source is not Resident's current binding.");
    if (!p.enabled || !p.session_uuid || p.launch_id == null)
        throw new HandoverError("Resident has no active binding to hand over.");
}
function writeNonceFile(db: DB, target: HandoverTarget, id: string, nonce: string): void {
    const cwd = target.cwd;
    const paths = residentStatePaths(cwd, stateDirectories.get(db) ?? defaultResidentStateRoot());
    ensureResidentStateDirectory(paths);
    const file = paths.handover;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    let expected: Row | undefined;
    if (stat) {
        let owned = false;
        if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.uid === process.getuid?.() && stat.size <= 4096) {
            const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
                const opened = fs.fstatSync(fd);
                if (opened.dev === stat.dev && opened.ino === stat.ino) {
                    const saved = JSON.parse(fs.readFileSync(fd, "utf8"));
                    const previous = typeof saved.handover_id === "string" && typeof saved.nonce === "string"
                        ? db.prepare("SELECT state,target_json,nonce_hash FROM resident_handovers WHERE id=?").get(saved.handover_id) as Row | undefined : undefined;
                    owned = !!previous && !OPEN.includes(previous.state) && JSON.parse(previous.target_json).cwd === cwd && sha(saved.nonce) === previous.nonce_hash;
                    if (owned)
                        expected = saved;
                }
            }
            catch { }
            finally {
                fs.closeSync(fd);
            }
        }
        if (!owned)
            throw new HandoverError("Existing handover file preserved: it is not a verified completed Earmark handover.");
        const current = fs.lstatSync(file);
        if (current.dev !== stat.dev || current.ino !== stat.ino)
            throw new HandoverError("Existing handover file preserved: it changed during preparation.");
    }
    writePrivateResidentRecord(file, { handover_id: id, nonce, session_uuid: target.session_uuid, launch_id: target.launch_id, pane_id: target.pane_id }, { expected, exclusive: !stat });
}
export function prepareHandover(db: DB, body: any, probes: HandoverProbes, now = Date.now(), hubMachine?: string): Row {
    ensureHandoverSchema(db);
    const store = new ResidentStore(db);
    const p = store.getProfile();
    const target = parseTarget(body, p.machine);
    sourceMatches(p, body?.source);
    if (body?.profile_fingerprint !== profileFingerprint(p))
        throw new HandoverError("Resident's profile changed. Read it again.");
    targetRecorded(db, p, target, hubMachine ?? p.machine);
    const live = probes.targetLive(target);
    if (!live.ok)
        throw new HandoverError(`Target live identity: ${live.reason}`);
    const id = randomUUID(), nonce = randomBytes(32).toString("hex");
    const source: HandoverSource = { handle: p.handle, session_uuid: p.session_uuid!, launch_id: p.launch_id!, harness: p.harness };
    const snapshot = carriedRows(db, source.session_uuid);
    const packet = JSON.stringify({ handover_id: id, source, target, snapshot });
    const created = db.transaction(() => {
        if (openHandover(db, now))
            return false;
        db.prepare(`INSERT INTO resident_handovers(id,state,source_json,target_json,profile_fingerprint,snapshot_json,packet_sha256,nonce_hash,expires_at)
      VALUES (?,'prepared',?,?,?,?,?,?,?)`).run(id, JSON.stringify(source), JSON.stringify(target), profileFingerprint(p), JSON.stringify(snapshot), sha(packet), sha(nonce), now + HANDOVER_TTL_MS);
        return true;
    })();
    if (!created)
        throw new HandoverError("Another handover is already open.");
    try {
        writeNonceFile(db, target, id, nonce);
    }
    catch (error) {
        db.prepare("UPDATE resident_handovers SET state='aborted',ended_at=?,end_reason='nonce_file_write_failed' WHERE id=? AND state='prepared'")
            .run(new Date(now).toISOString(), id);
        if (error instanceof HandoverError)
            throw error;
        throw new HandoverError("Handover preparation failed while writing its private file; preparation was aborted and the resident binding is unchanged.");
    }
    return { id, state: "prepared", packet_sha256: sha(packet), expires_at: new Date(now + HANDOVER_TTL_MS).toISOString() };
}
function load(db: DB, id: string, now: number): Row {
    expireHandovers(db, now);
    const h = db.prepare("SELECT * FROM resident_handovers WHERE id=?").get(id) as Row | undefined;
    if (!h)
        throw new HandoverError("No such handover.", 404);
    return h;
}
export function handoverPacket(h: Row): string {
    return JSON.stringify({ handover_id: h.id, source: JSON.parse(h.source_json), target: JSON.parse(h.target_json), snapshot: JSON.parse(h.snapshot_json) });
}
export function acknowledgeHandover(db: DB, id: string, session: string | undefined, body: any, now = Date.now()): Row {
    const h = load(db, id, now), t = JSON.parse(h.target_json) as HandoverTarget;
    if (session !== t.session_uuid)
        throw new HandoverError("Only the named target session can acknowledge.", 403);
    const left = Buffer.from(sha(String(body?.nonce ?? ""))), right = Buffer.from(h.nonce_hash);
    if (left.length !== right.length || !timingSafeEqual(left, right))
        throw new HandoverError("Invalid handover nonce.", 403);
    if (body?.packet_sha256 !== h.packet_sha256)
        throw new HandoverError("Acknowledge the exact packet you read.");
    if (h.state === "acknowledged" || h.state === "fenced")
        return { id, state: h.state };
    if (h.state !== "prepared")
        throw new HandoverError(`The handover is ${h.state}.`);
    db.prepare("UPDATE resident_handovers SET state='acknowledged',acknowledged_at=? WHERE id=? AND state='prepared'").run(new Date(now).toISOString(), id);
    return { id, state: "acknowledged" };
}
export function fenceHandover(db: DB, id: string, now = Date.now()): Row {
    const h = load(db, id, now);
    if (h.state === "fenced")
        return { id, state: "fenced" };
    if (h.state !== "acknowledged")
        throw new HandoverError("Fence only after the target acknowledged the packet.");
    db.prepare("UPDATE resident_handovers SET state='fenced',fenced_at=? WHERE id=? AND state='acknowledged'").run(new Date(now).toISOString(), id);
    return { id, state: "fenced" };
}
export function abortHandover(db: DB, id: string, now = Date.now()): Row {
    const h = load(db, id, now);
    if (!OPEN.includes(h.state))
        return { id, state: h.state };
    db.prepare("UPDATE resident_handovers SET state='aborted',ended_at=?,end_reason='aborted' WHERE id=? AND state=?").run(new Date(now).toISOString(), id, h.state);
    return { id, state: "aborted" };
}
function sourceInputQuiet(db: DB, p: ResidentProfile, now: number): Verdict {
    try {
        if (p.runtime_wake_uncertain || pendingWake(db))
            return { ok: false, reason: "a resident wake is unconfirmed" };
        if (pendingActiveSteer(db, p))
            return { ok: false, reason: "an active steer is pending" };
        if (pairOwnsInputRoute(db))
            return { ok: false, reason: "native pair input owns the route" };
        if (table(db, "resident_dispatch_receipts") && db.prepare(`SELECT 1 FROM resident_dispatch_receipts
      WHERE session_uuid=? AND handled_at IS NULL AND created_at>? LIMIT 1`).get(p.session_uuid, now - HANDOVER_SETTLE_MS))
            return { ok: false, reason: "a recent dispatch is still settling" };
        return { ok: true };
    }
    catch {
        return { ok: false, reason: "input state unavailable" };
    }
}
function forwardRetiredMail(db: DB, handover: string, from: string, to: string, targetSession: string): number[] {
    const unread = db.prepare(`SELECT * FROM ledger_messages m WHERE m.to_addr=? AND NOT EXISTS (SELECT 1 FROM ledger_deliveries d
    WHERE (d.consumer=? OR substr(d.consumer,1,?)=?) AND d.message_id=m.id) ORDER BY m.id`)
        .all(from, `session:${targetSession}`, `session:${targetSession}:`.length, `session:${targetSession}:`) as Row[];
    return unread.map(m => {
        const body = `Forwarded via @${from} retirement (handover ${handover}): original #${m.id} from @${m.from_handle}, ${m.ts}.\n\n${m.body}`;
        const fwd = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,reply_to,body,topic,priority)
      VALUES ('earmark',?,'note',NULL,?,'message','normal')`).run(to, body).lastInsertRowid);
        recordMessage(db, fwd, []);
        return fwd;
    });
}
export function sourceStoppedRemotely(db: DB, p: ResidentProfile, since: string): Verdict {
    try {
        const kill = db.prepare(`SELECT id,done_at FROM kills WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL)
      AND status='done' AND created_at>=? AND done_at IS NOT NULL ORDER BY done_at DESC LIMIT 1`)
            .get(p.machine.toLowerCase(), p.session_uuid, p.harness, since) as Row | undefined;
        if (!kill)
            return { ok: false, reason: "the source has not been stopped since the fence" };
        const inventory = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(p.machine) as Row | undefined;
        if (!inventory || !(Date.parse(inventory.updated_at) > Date.parse(kill.done_at)))
            return { ok: false, reason: "no device inventory reported since the source stop" };
        const panes = JSON.parse(inventory.panes_json);
        if (!Array.isArray(panes) || panes.some((x: Row) => !x.dead && x.session_uuid === p.session_uuid))
            return { ok: false, reason: "the source device still reports a live pane for the session" };
        return { ok: true, detail: { process: "stopped", kill_id: kill.id, inventory_at: inventory.updated_at } };
    }
    catch {
        return { ok: false, reason: "source stop evidence unavailable" };
    }
}
export function fencedHandoverSource(db: DB, now = Date.now()): HandoverSource | null {
    try {
        const h = openHandover(db, now);
        return h?.state === "fenced" ? JSON.parse(h.source_json) : null;
    }
    catch {
        return null;
    }
}
export function cutoverHandover(db: DB, id: string, body: any, probes: HandoverProbes, now = Date.now(), hubMachine?: string): Row {
    const store = new ResidentStore(db);
    const h = load(db, id, now);
    if (h.state !== "fenced")
        throw new HandoverError("Cut over only a fenced, acknowledged handover.");
    const source = JSON.parse(h.source_json) as HandoverSource, target = JSON.parse(h.target_json) as HandoverTarget;
    const before = store.getProfile();
    if (body?.profile_fingerprint !== h.profile_fingerprint || profileFingerprint(before) !== h.profile_fingerprint)
        throw new HandoverError("Resident's profile changed since prepare. Abort and prepare again.");
    sourceMatches(before, source);
    targetRecorded(db, before, target, hubMachine ?? before.machine);
    const quiet = sourceInputQuiet(db, before, now);
    if (!quiet.ok)
        throw new HandoverError(`Source not positively idle: ${quiet.reason}. The fence stays in place.`);
    const cross = target.machine !== before.machine.toLowerCase();
    const idle = cross ? sourceStoppedRemotely(db, before, h.fenced_at) : probes.sourceIdle(before, h.fenced_at);
    if (!idle.ok)
        throw new HandoverError(`Source not positively idle: ${idle.reason}. The fence stays in place.`);
    const live = probes.targetLive(target);
    if (!live.ok)
        throw new HandoverError(`Target live identity: ${live.reason}`);
    const snapshot = JSON.parse(h.snapshot_json);
    const result = db.transaction(() => {
        const p = store.getProfile();
        if (profileFingerprint(p) !== h.profile_fingerprint || !sourceInputQuiet(db, p, now).ok)
            return null;
        if ((db.prepare("SELECT state FROM resident_handovers WHERE id=?").get(id) as Row).state !== "fenced")
            return null;
        const carried = carriedRows(db, source.session_uuid);
        const same = (a: any[], b: any[]) => JSON.stringify(a) === JSON.stringify(b);
        if (!same(snapshot.open_outbox.filter((r: Row) => r.status === "uncertain"), carried.open_outbox.filter((r: Row) => r.status === "uncertain")) ||
            !same(snapshot.isolated_native, carried.isolated_native))
            return "changed";
        const previous = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(source.handle) as Row;
        db.prepare("INSERT INTO meta(k,v) VALUES ('resident_previous_identity',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(previous));
        db.prepare("UPDATE ledger_agents SET session_uuid=NULL WHERE handle=? AND session_uuid=?").run(target.handle, target.session_uuid);
        db.prepare(`UPDATE ledger_agents SET machine=?,harness=?,session_uuid=?,last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE handle=?`)
            .run(target.machine, target.harness, target.session_uuid, source.handle);
        const cursors = db.prepare("SELECT consumer,last_id FROM ledger_cursors WHERE consumer=? OR substr(consumer,1,?)=?")
            .all(`session:${source.session_uuid}`, `session:${source.session_uuid}:`.length, `session:${source.session_uuid}:`) as Row[];
        for (const c of cursors)
            db.prepare("INSERT INTO ledger_cursors(consumer,last_id) VALUES (?,?) ON CONFLICT(consumer) DO UPDATE SET last_id=excluded.last_id")
                .run(String(c.consumer).replace(source.session_uuid, target.session_uuid), c.last_id);
        db.prepare(`INSERT OR IGNORE INTO ledger_deliveries(consumer,message_id) SELECT replace(consumer,?,?),message_id FROM ledger_deliveries
      WHERE consumer=? OR substr(consumer,1,?)=?`).run(source.session_uuid, target.session_uuid, `session:${source.session_uuid}`, `session:${source.session_uuid}:`.length, `session:${source.session_uuid}:`);
        const forwarded = forwardRetiredMail(db, id, target.handle, source.handle, target.session_uuid);
        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .run(`ledger_retired_handle:${target.handle}`, JSON.stringify({ successor: source.handle, handover: id }));
        store.patchProfile({ machine: target.machine, harness: target.harness as ResidentProfile["harness"], model: target.model, reasoning_effort: target.reasoning_effort, cwd: target.cwd,
            session_uuid: target.session_uuid, launch_id: target.launch_id, launch_bind_nonce_hash: null, takeover_handle: false });
        const previousBinding = { machine: before.machine, harness: before.harness, model: before.model,
            reasoning_effort: before.reasoning_effort, cwd: before.cwd, session_uuid: before.session_uuid,
            launch_id: before.launch_id, launch_bind_nonce_hash: before.launch_bind_nonce_hash, takeover_handle: before.takeover_handle };
        const previousBindingReceipt = (db.prepare("SELECT v FROM meta WHERE k='resident_binding_receipt'").get() as Row | undefined)?.v ?? null;
        db.prepare("INSERT INTO meta(k,v) VALUES (?,?)").run(recoveryKey(id), JSON.stringify({ source: secretRecord(db), target_secret_state: null }));
        const receipt = { handover_id: id, source, target, previous_binding: previousBinding,
            previous_binding_receipt: previousBindingReceipt, previous_secret_state: bindingSecretState(db),
            committed_profile_fingerprint: profileFingerprint(store.getProfile()), committed_at: new Date(now).toISOString(),
            source_idle: idle.detail ?? null, target_live: live.detail ?? null,
            carried_before: snapshot, carried_after: carried, forwarded_message_ids: forwarded,
            carried_unhandled_dispatch_ids: carried.unhandled_dispatches.map((d: Row) => d.id) };
        db.prepare("INSERT INTO meta(k,v) VALUES ('resident_binding_receipt',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .run(JSON.stringify({ launch_id: target.launch_id, session_uuid: target.session_uuid, handover_id: id }));
        db.prepare("UPDATE resident_handovers SET state='committed',ended_at=?,end_reason='committed',receipt_json=? WHERE id=?")
            .run(new Date(now).toISOString(), JSON.stringify(receipt), id);
        return receipt;
    })();
    if (result === "changed")
        throw new HandoverError("Carried unknown rows changed while fenced. Inspect before retrying; nothing was committed.");
    if (!result)
        throw new HandoverError("Resident's state changed during cutover; nothing was committed.");
    return { id, state: "committed", session_uuid: target.session_uuid, receipt: result };
}
export function restoreUnreadyHandover(db: DB, id: string, now = Date.now()): void {
    db.transaction(() => {
        const h = load(db, id, now), store = new ResidentStore(db), p = store.getProfile();
        if (h.state !== "committed" || h.ready_at != null)
            throw new HandoverError("Only an unconfirmed committed handover can restore its source.");
        const target = JSON.parse(h.target_json) as HandoverTarget, source = JSON.parse(h.source_json) as HandoverSource;
        let receipt: Row;
        try {
            receipt = JSON.parse(h.receipt_json);
        }
        catch {
            throw new HandoverError("Saved source binding unavailable.");
        }
        const saved = receipt?.previous_binding;
        const fields = ["machine", "harness", "model", "reasoning_effort", "cwd", "session_uuid", "launch_id", "launch_bind_nonce_hash", "takeover_handle"];
        if (!saved || Object.keys(saved).length !== fields.length || !fields.every(k => Object.hasOwn(saved, k)))
            throw new HandoverError("Saved source binding unavailable.");
        const previous = Object.fromEntries(fields.map(k => [k, saved[k]]));
        if (h.adopted_at != null && previous.machine === target.machine) {
            let distinct = false;
            try {
                distinct = fs.realpathSync(previous.cwd) !== fs.realpathSync(target.cwd);
            }
            catch { }
            if (!distinct)
                throw new HandoverError("The source and target local proof files are not proven separate.");
        }
        const recovery = recoveryRecord(db, id);
        let sourceSecret = secretRecord(db);
        if (h.adopted_at != null) {
            if (!recovery || !(recovery.source === null || typeof recovery.source === "string") ||
                sha(recovery.source ?? "") !== receipt.previous_secret_state || recovery.target_secret_state !== bindingSecretState(db))
                throw new HandoverError("The binding proof changed or its recovery record is unavailable.");
            sourceSecret = recovery.source;
        }
        else if (bindingSecretState(db) !== receipt.previous_secret_state) {
            throw new HandoverError("The binding proof changed; nothing was restored.");
        }
        if (typeof receipt.previous_secret_state !== "string" ||
            typeof receipt.committed_profile_fingerprint !== "string" || profileFingerprint(p) !== receipt.committed_profile_fingerprint ||
            previous.session_uuid !== source.session_uuid || previous.launch_id !== source.launch_id ||
            previous.harness !== source.harness || p.handle !== source.handle || p.session_uuid !== target.session_uuid ||
            p.launch_id !== target.launch_id || p.machine !== target.machine || p.harness !== target.harness || p.cwd !== target.cwd ||
            profileFingerprint({ ...p, ...previous }) !== h.profile_fingerprint)
            throw new HandoverError("The binding changed or its saved source is unavailable; nothing was restored.");
        const agent = db.prepare("SELECT session_uuid,machine,harness FROM ledger_agents WHERE handle=?").get(source.handle) as Row | undefined;
        if (!agent || agent.session_uuid !== target.session_uuid || agent.machine !== target.machine || agent.harness !== target.harness)
            throw new HandoverError("The registered resident identity changed; nothing was restored.");
        if (!(receipt.previous_binding_receipt === null || typeof receipt.previous_binding_receipt === "string"))
            throw new HandoverError("Saved source binding receipt unavailable.");
        if (sourceSecret === null)
            db.prepare("DELETE FROM meta WHERE k='resident_session_secret:v1'").run();
        else
            db.prepare("INSERT INTO meta(k,v) VALUES ('resident_session_secret:v1',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(sourceSecret);
        store.patchProfile(previous);
        db.prepare("UPDATE ledger_agents SET session_uuid=?,machine=?,harness=? WHERE handle=?")
            .run(previous.session_uuid, previous.machine, previous.harness, source.handle);
        if (receipt.previous_binding_receipt === null)
            db.prepare("DELETE FROM meta WHERE k='resident_binding_receipt'").run();
        else if (typeof receipt.previous_binding_receipt === "string")
            db.prepare("INSERT INTO meta(k,v) VALUES ('resident_binding_receipt',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
                .run(receipt.previous_binding_receipt);
        db.prepare("DELETE FROM meta WHERE k=?").run(recoveryKey(id));
        db.prepare("UPDATE resident_handovers SET state='aborted',ended_at=?,end_reason='unconfirmed source restored' WHERE id=?")
            .run(new Date(now).toISOString(), id);
    })();
}
export function adoptHandover(db: DB, id: string, session: string | undefined, body: any, now = Date.now()): {
    id: string;
    secret: string;
} {
    const h = load(db, id, now), t = JSON.parse(h.target_json) as HandoverTarget;
    if (session !== t.session_uuid)
        throw new HandoverError("Only the named target session can adopt.", 403);
    const left = Buffer.from(sha(String(body?.nonce ?? ""))), right = Buffer.from(h.nonce_hash);
    if (left.length !== right.length || !timingSafeEqual(left, right))
        throw new HandoverError("Invalid handover nonce.", 403);
    if (h.state !== "committed")
        throw new HandoverError(`The handover is ${h.state}; adopt only after the cutover.`);
    const p = new ResidentStore(db).getProfile();
    if (p.session_uuid !== t.session_uuid || p.launch_id !== t.launch_id)
        throw new HandoverError("Resident's binding has moved on since this handover.");
    const secret = db.transaction(() => {
        const first = (db.prepare("SELECT adopted_at FROM resident_handovers WHERE id=?").get(id) as Row).adopted_at == null;
        const recovery = recoveryRecord(db, id);
        let receipt: Row | null = null;
        try {
            receipt = JSON.parse(h.receipt_json);
        }
        catch { }
        if (h.ready_at == null && typeof receipt?.previous_secret_state === "string" && (!recovery ||
            !(recovery.source === null || typeof recovery.source === "string") || sha(recovery.source ?? "") !== receipt.previous_secret_state))
            throw new HandoverError("Source recovery metadata is unavailable; no secret was issued.");
        const issued = issueResidentSecret(db, p, first, now);
        if (issued && first)
            db.prepare("UPDATE resident_handovers SET adopted_at=? WHERE id=? AND adopted_at IS NULL").run(now, id);
        if (issued && recovery)
            db.prepare("UPDATE meta SET v=? WHERE k=?")
                .run(JSON.stringify({ ...recovery, target_secret_state: bindingSecretState(db) }), recoveryKey(id));
        return issued;
    })();
    if (!secret)
        throw new HandoverError("This handover was already adopted.");
    return { id, secret };
}
export function recordHandoverReady(db: DB, p: ResidentProfile, secret: string | undefined, now = Date.now()): void {
    try {
        if (!p.enabled || checkResidentSecret(db, p, secret) !== "valid")
            return;
        let receipt: Row;
        try {
            receipt = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='resident_binding_receipt'").get() as Row | undefined)?.v ?? "null");
        }
        catch {
            return;
        }
        if (typeof receipt?.handover_id !== "string")
            return;
        const saved = db.prepare("SELECT * FROM resident_handovers WHERE id=? AND state='committed' AND adopted_at IS NOT NULL").get(receipt.handover_id) as Row | undefined;
        if (!saved || handoverTargetReady(db, saved))
            return;
        db.transaction(() => {
            const current = new ResidentStore(db).getProfile();
            if (current.session_uuid !== p.session_uuid || current.launch_id !== p.launch_id || checkResidentSecret(db, current, secret) !== "valid")
                return;
            const h = db.prepare("SELECT * FROM resident_handovers WHERE id=? AND state='committed' AND adopted_at IS NOT NULL").get(receipt.handover_id) as Row | undefined;
            if (!h || handoverTargetReady(db, h))
                return;
            let target: HandoverTarget;
            try {
                target = JSON.parse(h.target_json);
            }
            catch {
                return;
            }
            if (target.session_uuid !== current.session_uuid || target.launch_id !== current.launch_id || target.machine !== current.machine ||
                target.harness !== current.harness || target.cwd !== current.cwd)
                return;
            db.prepare("UPDATE resident_handovers SET ready_at=COALESCE(ready_at,?),ready_secret_state=? WHERE id=?")
                .run(now, bindingSecretState(db), h.id);
            db.prepare("DELETE FROM meta WHERE k=?").run(recoveryKey(h.id));
        })();
    }
    catch { }
}
export function handoverOwner(c: any, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, policy?: () => BrowserOriginPolicy): boolean {
    const a = auth(c);
    if (!a.ok || a.machine || c.req.header("x-earmark-resident-session") || c.req.header("authorization"))
        return false;
    const principal = ownerBrowserSession(c, db);
    if (!principal || !policy)
        return false;
    const origin = verifiedBrowserOrigin(c, policy());
    return Boolean(origin && sameBrowserOrigin(c, origin) && (c.req.method === "GET" || validBrowserCsrf(c, principal)));
}
export interface HandoverApiOptions {
    stateDirectory?: string;
    machine: string;
    browserOriginPolicy?: () => BrowserOriginPolicy;
    probes: () => HandoverProbes;
    now?: () => number;
}
export function mountResidentHandover(app: Hono, db: DB, auth: (c: any) => {
    ok: boolean;
    machine: string | null;
}, options: HandoverApiOptions): void {
    ensureHandoverSchema(db);
    if (options.stateDirectory)
        stateDirectories.set(db, options.stateDirectory);
    const base = "/api/v1/ledger/resident/handover";
    const now = () => (options.now ?? Date.now)();
    const fail = (c: any, e: unknown) => e instanceof HandoverError ? c.json({ error: e.message }, e.status)
        : c.json({ error: "Handover state unavailable; nothing was changed." }, 409);
    const owner = (c: any) => handoverOwner(c, db, auth, options.browserOriginPolicy);
    const machineSession = (c: any) => { const a = auth(c); return a.ok && a.machine === options.machine ? c.req.header("x-earmark-handover-session") : undefined; };
    const json = async (c: any) => c.req.json().catch(() => null);
    app.get(base, c => {
        if (!owner(c))
            return c.json({ error: "Owner dashboard required." }, 403);
        const open = openHandover(db, now());
        return c.json({ open: open ? { id: open.id, state: open.state, packet_sha256: open.packet_sha256, expires_at: open.expires_at,
                source: JSON.parse(open.source_json), target: JSON.parse(open.target_json) } : null });
    });
    app.post(base, async (c) => {
        if (!owner(c))
            return c.json({ error: "Owner dashboard required." }, 403);
        try {
            return c.json(prepareHandover(db, await json(c), options.probes(), now(), options.machine));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(base + "/:id/packet", c => {
        try {
            const h = load(db, String(c.req.param("id")), now()), t = JSON.parse(h.target_json) as HandoverTarget;
            if (machineSession(c) !== t.session_uuid)
                return c.json({ error: "Only the named target session can read its packet." }, 403);
            return c.json({ packet: JSON.parse(handoverPacket(h)), packet_sha256: h.packet_sha256, state: h.state });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/local-state", async (c) => {
        c.header("Cache-Control", "no-store");
        try {
            const h = db.prepare("SELECT * FROM resident_handovers WHERE id=?").get(String(c.req.param("id"))) as Row | undefined;
            if (!h || ![...OPEN, "committed"].includes(h.state) || h.state !== "committed" && h.expires_at <= now())
                throw new HandoverError("Handover is not available.", 409);
            const t = JSON.parse(h.target_json) as HandoverTarget, body = await json(c);
            if (machineSession(c) !== t.session_uuid)
                throw new HandoverError("Only the named target session can verify its proof.", 403);
            const left = Buffer.from(sha(String(body?.nonce ?? ""))), right = Buffer.from(h.nonce_hash);
            if (left.length !== right.length || !timingSafeEqual(left, right))
                throw new HandoverError("Invalid handover proof.", 403);
            return c.json({ session_uuid: t.session_uuid, launch_id: t.launch_id, pane_id: t.pane_id, cwd: t.cwd });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/ack", async (c) => {
        try {
            return c.json(acknowledgeHandover(db, String(c.req.param("id")), machineSession(c), await json(c), now()));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/adopt", async (c) => {
        c.header("Cache-Control", "no-store");
        try {
            return c.json(adoptHandover(db, String(c.req.param("id")), machineSession(c), await json(c), now()));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/fence", c => {
        if (!owner(c))
            return c.json({ error: "Owner dashboard required." }, 403);
        try {
            return c.json(fenceHandover(db, String(c.req.param("id")), now()));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/cutover", async (c) => {
        if (!owner(c))
            return c.json({ error: "Owner dashboard required." }, 403);
        try {
            return c.json(cutoverHandover(db, String(c.req.param("id")), await json(c), options.probes(), now(), options.machine));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(base + "/:id/abort", c => {
        if (!owner(c))
            return c.json({ error: "Owner dashboard required." }, 403);
        try {
            return c.json(abortHandover(db, String(c.req.param("id")), now()));
        }
        catch (e) {
            return fail(c, e);
        }
    });
}
export function earmarkStopped(db: DB, p: ResidentProfile, since: string | null): Row | null {
    try {
        if (since) {
            const kill = db.prepare(`SELECT id FROM kills WHERE machine=? AND session_uuid=? AND (harness=? OR harness IS NULL)
        AND status='done' AND created_at>=? ORDER BY id DESC LIMIT 1`).get(p.machine.toLowerCase(), p.session_uuid, p.harness, since) as Row | undefined;
            if (kill)
                return { kill_id: kill.id };
        }
        const launch = p.launch_id == null ? undefined : db.prepare("SELECT id,status FROM launches WHERE id=?").get(p.launch_id) as Row | undefined;
        return launch?.status === "failed" ? { failed_launch_id: launch.id } : null;
    }
    catch {
        return null;
    }
}
export function defaultHandoverProbes(db: DB, runtime: TmuxRuntime = new TmuxRuntime()): HandoverProbes {
    return {
        sourceIdle(p, since) {
            const uuid = p.session_uuid;
            if (!uuid)
                return { ok: false, reason: "no bound source session" };
            const file = wakeTranscriptFile(p.harness, uuid);
            if (!file)
                return { ok: false, reason: "source transcript unavailable" };
            const panes = runtime.panes(true).filter(x => !x.dead && x.harness === p.harness && x.session_uuid === uuid);
            const pids = sessionProcesses(p.harness, uuid, file);
            if (!panes.length && !pids.length) {
                const stop = earmarkStopped(db, p, since ?? null);
                if (stop)
                    return { ok: true, detail: { process: "stopped", ...stop } };
            }
            if (!savedIdle(p.harness, uuid, HANDOVER_SETTLE_MS))
                return { ok: false, reason: "source transcript not settled idle" };
            if (p.harness === "codex" && readCodexActiveTurn(file)?.completed !== true)
                return { ok: false, reason: "source turn completion not proven" };
            if (!panes.length && !pids.length)
                return { ok: true, detail: { process: "absent" } };
            if (panes.length !== 1 || pids.length !== 1 || !processInPane(pids[0], panes[0].pid))
                return { ok: false, reason: "source pane/process identity is ambiguous" };
            if (p.harness === "codex") {
                const composer = readCodexComposer(runtime, panes[0].id);
                if (!composer || !composer.empty || composer.hidden || composer.attachment)
                    return { ok: false, reason: "source composer not positively empty" };
            }
            else if (!runtime.idle(panes[0].id, p.harness))
                return { ok: false, reason: "source composer not positively idle" };
            return { ok: true, detail: { pane: panes[0].id, pid: pids[0] } };
        },
        targetLive(t) {
            const panes = runtime.panes(true).filter(x => x.id === t.pane_id);
            if (panes.length !== 1 || panes[0].dead)
                return { ok: false, reason: "target pane unavailable" };
            const pane = panes[0];
            if (pane.managed === false || pane.launch_id !== t.launch_id || pane.harness !== t.harness || pane.session_uuid !== t.session_uuid)
                return { ok: false, reason: "target pane tags do not match" };
            const where = runtime.target(pane.id);
            const report = db.prepare("SELECT tmux_target,updated_at FROM session_runtime WHERE machine=? AND harness=? AND session_uuid=?")
                .get(t.machine, t.harness, t.session_uuid) as Row | undefined;
            if (t.harness !== "antigravity" && (!report || report.tmux_target !== where || !(Date.parse(report.updated_at) >= pane.created_at)))
                return { ok: false, reason: "no fresh runtime report at the pane's current target" };
            const file = wakeTranscriptFile(t.harness, t.session_uuid);
            const pids = file ? sessionProcesses(t.harness, t.session_uuid, file) : [];
            if (pids.length !== 1 || !processInPane(pids[0], pane.pid))
                return { ok: false, reason: "target process is not exactly one process in the pane" };
            return { ok: true, detail: { target: where, pid: pids[0] } };
        },
    };
}
