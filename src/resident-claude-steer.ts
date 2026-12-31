import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import type { SteeringCheckpoint } from "./resident-steering.js";
import { claudeEmptyRendition, claudeFooterRow, claudeTurnRegion, claudeSupportedFooter, type TmuxRuntime } from "./tmux-runtime.js";
import { isHeartbeatInput } from "./heartbeat-input.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject, type NativeExecutable } from "./native-runtime-acceptance.js";
import { pendingWake } from "./resident-wake.js";
import { openHandover } from "./resident-handover.js";
export const CLAUDE_STEER_KEY = "resident_claude_steer:v1";
export const CLAUDE_STEER_CONTRACT = Object.freeze({ contract: "resident-claude-steer", version: "3" });
export const CLAUDE_STEER_PROMPT = "Resident: Owner sent a follow-up while you were working. Handle it in this turn: read it in your resident inbox, " +
    "apply any correction to the work in progress, and answer through the resident reply command with its request ID. Do not repeat completed replies.";
export interface ResidentClaudeSteer {
    schemaVersion: 1;
    enabled: boolean;
    machine: string;
    sessionUuid: string;
    launchId: number;
    subject: NativeAcceptanceSubject;
    subjectKey: string;
    generation: string;
    updatedAt: number;
}
export function readResidentClaudeSteer(db: DB): ResidentClaudeSteer | null {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(CLAUDE_STEER_KEY) as {
        v: string;
    } | undefined)?.v;
    return raw ? JSON.parse(raw) : null;
}
function contractSubject(s: NativeAcceptanceSubject | undefined, machine: string): boolean {
    return Boolean(s && s.machine === machine && s.harness === "claude-code" && s.operation === "active-steer" &&
        s.adapter.contract === CLAUDE_STEER_CONTRACT.contract && s.adapter.version === CLAUDE_STEER_CONTRACT.version);
}
export function residentClaudeSteerAllowed(db: DB, p: ResidentProfile, running?: () => NativeExecutable | null): boolean {
    try {
        const c = readResidentClaudeSteer(db);
        if (!(c?.enabled && p.harness === "claude-code" && c.machine === p.machine && c.sessionUuid === p.session_uuid &&
            p.launch_id != null && !p.launch_bind_nonce_hash && contractSubject(c.subject, p.machine) && acceptanceSubjectKey(c.subject) === c.subjectKey &&
            lookupNativeAcceptance(db, c.subject).outcome === "passed"))
            return false;
        if (!running)
            return true;
        const observed = running(), accepted = c.subject.owner.executable;
        return Boolean(observed && observed.realpath === accepted.realpath && observed.sha256 === accepted.sha256 && observed.size === accepted.size);
    }
    catch {
        return false;
    }
}
export function configureResidentClaudeSteer(db: DB, options: {
    machine: string;
    profile: () => ResidentProfile;
    enabled: boolean;
    sessionUuid?: string;
    launchId?: number;
    subject?: NativeAcceptanceSubject;
}): ResidentClaudeSteer | null {
    return db.transaction(() => {
        const previous = readResidentClaudeSteer(db), p = options.profile();
        if (!options.enabled) {
            if (!previous)
                return null;
            const off = { ...previous, enabled: false, generation: randomUUID(), updatedAt: Date.now() };
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(off), CLAUDE_STEER_KEY);
            return off;
        }
        if (p.machine !== options.machine)
            throw Error("Use this hub's resident machine.");
        const handover = openHandover(db), target = handover ? JSON.parse(handover.target_json) : null;
        const current = p.harness === "claude-code" && p.session_uuid === options.sessionUuid && p.launch_id === options.launchId && !p.launch_bind_nonce_hash;
        const incoming = target?.harness === "claude-code" && target.session_uuid === options.sessionUuid && target.launch_id === options.launchId;
        if (!current && !incoming)
            throw Error("Name the bound Claude resident or the open handover's target exactly.");
        if (current && (pendingWake(db) || p.runtime_wake_uncertain))
            throw Error("Resolve pending resident input before enabling.");
        const subject = structuredClone(options.subject);
        if (!contractSubject(subject, p.machine) || lookupNativeAcceptance(db, subject!).outcome !== "passed")
            throw Error("Exact runtime acceptance for the Claude steer contract is incomplete.");
        const config: ResidentClaudeSteer = { schemaVersion: 1, enabled: true, machine: p.machine, sessionUuid: options.sessionUuid!,
            launchId: options.launchId!, subject: subject!, subjectKey: acceptanceSubjectKey(subject!), generation: randomUUID(), updatedAt: Date.now() };
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(CLAUDE_STEER_KEY, JSON.stringify(config));
        return config;
    }).immediate();
}
export function mountResidentClaudeSteer(app: Hono, db: DB, options: {
    machine: string;
    operator: (c: any) => boolean;
    profile: () => ResidentProfile;
}): void {
    const base = "/api/v1/ledger/resident/runtime/claude-steer";
    const guard = async (c: any, next: () => Promise<void>) => {
        if (!options.operator(c) || c.req.header("x-earmark-resident-session"))
            return c.json({ error: "Hub operator access required." }, 403);
        c.header("Cache-Control", "no-store");
        await next();
    };
    const status = () => {
        let config: ResidentClaudeSteer | null = null, state = "ok";
        try {
            config = readResidentClaudeSteer(db);
        }
        catch {
            state = "corrupt";
        }
        return { config, config_state: state, allowed_now: residentClaudeSteerAllowed(db, options.profile()), recent: recentClaudeSteers(db),
            semantics: "Mid-turn typed input only: empty composer under the working spinner, exact prompt, one Enter, transcript readback. " +
                "No re-Enter, draft clearing or resend. allowed_now covers the configuration; each steer also requires the accepted executable." };
    };
    app.get(base, guard, c => c.json(status()));
    app.patch(base, guard, bodyLimit({ maxSize: 8192, onError: c => c.json({ error: "Settings are too large." }, 413) }), async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.enabled !== "boolean" ||
            Object.keys(b).some(k => !["enabled", "session_uuid", "launch_id", "subject"].includes(k)) ||
            (b.enabled === false && Object.keys(b).length !== 1))
            return c.json({ error: "Supply enabled:false alone, or enabled:true with session_uuid, launch_id and the accepted subject." }, 400);
        try {
            configureResidentClaudeSteer(db, { machine: options.machine, profile: options.profile, enabled: b.enabled,
                sessionUuid: b.session_uuid, launchId: b.launch_id, subject: b.subject });
            return c.json(status());
        }
        catch (e) {
            return c.json({ error: e instanceof Error ? e.message : "Settings need inspection." }, 409);
        }
    });
}
export type ClaudeSteerState = "pasting" | "entered" | "queued" | "observed" | "withdrawn" | "not_sent" | "held" | "retired";
export function ensureClaudeSteerSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_claude_steers(
    session_uuid TEXT NOT NULL,request_id INTEGER NOT NULL,revision TEXT NOT NULL,intent_id TEXT NOT NULL,
    launch_id INTEGER NOT NULL,prompt_sha256 TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pasting','entered','queued','observed','withdrawn','not_sent','held','retired')),
    PRIMARY KEY(session_uuid,request_id,revision));
    CREATE INDEX IF NOT EXISTS resident_claude_steer_intent ON resident_claude_steers(intent_id);`);
}
export function claudeSteerUsed(db: DB, sessionUuid: string, requestId: number, revision: string): boolean {
    ensureClaudeSteerSchema(db);
    return Boolean(db.prepare("SELECT 1 FROM resident_claude_steers WHERE session_uuid=? AND request_id=? AND revision=? AND state!='not_sent'")
        .get(sessionUuid, requestId, revision));
}
export function recordClaudeSteer(db: DB, intentId: string, state: ClaudeSteerState, now: number, claim?: {
    sessionUuid: string;
    launchId: number;
    promptSha256: string;
    requests: {
        id: number;
        revision: string;
    }[];
}): void {
    ensureClaudeSteerSchema(db);
    if (!claim) {
        db.prepare("UPDATE resident_claude_steers SET state=?,updated_at=? WHERE intent_id=?").run(state, now, intentId);
        return;
    }
    const row = db.prepare(`INSERT INTO resident_claude_steers VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_uuid,request_id,revision) DO UPDATE SET intent_id=excluded.intent_id,launch_id=excluded.launch_id,
      prompt_sha256=excluded.prompt_sha256,created_at=excluded.created_at,updated_at=excluded.updated_at,state=excluded.state
    WHERE resident_claude_steers.state='not_sent'`);
    for (const r of claim.requests)
        if (!row.run(claim.sessionUuid, r.id, r.revision, intentId, claim.launchId, claim.promptSha256, now, now, state).changes)
            throw Error("Request was already steered in this session.");
}
export function recentClaudeSteers(db: DB): {
    request_id: number;
    state: string;
    created_at: number;
    updated_at: number;
}[] {
    try {
        ensureClaudeSteerSchema(db);
        return db.prepare("SELECT request_id,state,created_at,updated_at FROM resident_claude_steers ORDER BY created_at DESC,request_id DESC LIMIT 20").all() as never;
    }
    catch {
        return [];
    }
}
export const CLAUDE_TURN_WORKING = /^[·✢✳✶✻✽*] [^\s…][^…]{0,48}…(?: \([^()]{0,80}\))?$/u;
const CLAUDE_FOOTER_RUNNING = / · (?:(esc to interrupt)(?: · ↓ to manage)?|↓ to manage)$/u;
const BLOCKING = /allow once|approve|trust this folder|sign in|log in|not logged in|login required|rate limit reached|usage limit reached|reconnecting|bypass permissions mode/i;
const strip = (ansi: string) => ansi.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, "");
export type ClaudeSteerScreen = {
    working: boolean;
    composer: "empty" | "complete" | "prefix" | "other";
};
export function readClaudeSteerScreen(runtime: TmuxRuntime, id: string, expected = ""): ClaudeSteerScreen | null {
    if (expected && (/[^\x20-\x7e]/.test(expected) || expected !== expected.trim()))
        return null;
    const run = runtime.claudeReadSequence?.(id) ?? ((args: string[]) => runtime.run(args));
    const position = () => run(["display-message", "-p", "-t", id, "#{cursor_x}|#{cursor_y}|#{pane_in_mode}|#{pane_width}|#{pane_height}"]);
    const before = position(), [x, y, mode, width, height] = before.split("|").map(Number);
    if (mode !== 0 || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || y < 1 || !Number.isSafeInteger(width) || width < 20 ||
        !Number.isSafeInteger(height) || y + 1 >= height)
        return null;
    const capture = () => run(["capture-pane", "-e", "-p", "-t", id]);
    const ansi = capture(), lines = strip(ansi).split("\n"), rule = new RegExp(`^[─━]{${width}}$`);
    if (!rule.test(lines[y + 1] ?? ""))
        return null;
    let top = y - 1;
    while (top >= 0 && y - top <= 12 && !rule.test(lines[top] ?? ""))
        top--;
    if (top < 0 || y - top > 12)
        return null;
    const rows = lines.slice(top + 1, y + 1);
    if (!/^❯[  ]/.test(rows[0] ?? "") || rows.slice(1).some(r => !/^ {2}/.test(r) && r.trim()))
        return null;
    const footer = claudeFooterRow(lines.slice(y + 2));
    const suffix = footer ? CLAUDE_FOOTER_RUNNING.exec(footer) : null;
    if (!footer || !claudeSupportedFooter(suffix ? footer.slice(0, suffix.index) : footer))
        return null;
    const turn = claudeTurnRegion(lines, top);
    if (!turn.bounded)
        return null;
    const live = turn.live;
    if (BLOCKING.test([...live, ...lines.slice(y + 1)].join("\n")))
        return null;
    const working = Boolean(suffix?.[1]) || live.some(row => CLAUDE_TURN_WORKING.test(row.trimEnd()));
    if (/\[Image(?: #|\])|\[Attachment|\[Pasted /i.test([lines[top - 1] ?? "", ...rows].join("\n")))
        return { working, composer: "other" };
    const region = (text: string) => text.split("\n").slice(top).join("\n");
    const settled = () => before === position() && region(ansi) === region(capture()) && before === position();
    const line = lines[y];
    if (!expected) {
        const empty = rows.length === 1 && x === 2 && claudeEmptyRendition(ansi, y, line.length === 2);
        return empty && settled() ? { working, composer: "empty" } : { working, composer: "other" };
    }
    if (line.slice(x).trim())
        return { working, composer: "other" };
    let remaining = expected;
    for (const [i, row] of rows.entries()) {
        const part = (i === 0 ? row.replace(/^❯[  ]/, "") : row).trim();
        if (!remaining.startsWith(part))
            return { working, composer: "other" };
        remaining = remaining.slice(part.length).trimStart();
    }
    if (remaining)
        return { working, composer: remaining.length < expected.length ? "prefix" : "other" };
    return x === line.trimEnd().length && settled() ? { working, composer: "complete" } : { working, composer: "prefix" };
}
export type ClaudeSteerEvidence = {
    status: "observed" | "queued" | "withdrawn" | "pending" | "unavailable";
    checkpoint: SteeringCheckpoint;
    at?: number;
};
export function isClaudeSteerInput(o: any, prompt: string): boolean {
    if (o?.type === "attachment" && !o.isSidechain) {
        const a = o.attachment;
        return a?.type === "queued_command" && a.prompt === prompt && (a.commandMode ?? "prompt") === "prompt" && (a.origin?.kind ?? "human") === "human";
    }
    return isHeartbeatInput(o, "claude-code", prompt);
}
export function observeClaudeSteer(checkpoint: SteeringCheckpoint, prompt: string, queued = false): ClaudeSteerEvidence {
    const next = { ...checkpoint };
    let fd: number | undefined, status: ClaudeSteerEvidence["status"] = queued ? "queued" : "pending", at: number | undefined;
    try {
        fd = fs.openSync(next.file, "r");
        const stat = fs.fstatSync(fd);
        if (stat.dev !== next.dev || stat.ino !== next.ino || stat.size < next.cursor)
            return { status: "unavailable", checkpoint: next };
        for (let batch = 0; batch < 4 && next.cursor < stat.size; batch++) {
            const length = Math.min(1024 * 1024, stat.size - next.cursor), bytes = Buffer.alloc(length);
            fs.readSync(fd, bytes, 0, length, next.cursor);
            let start = 0, newline: number;
            while ((newline = bytes.indexOf(10, start)) >= 0) {
                if (!next.skipping) {
                    let o: any;
                    try {
                        o = JSON.parse(bytes.subarray(start, newline).toString("utf8"));
                    }
                    catch { }
                    const time = Date.parse(o?.timestamp), recent = !o?.metadata?.retained_source || (Number.isFinite(time) && time >= (next.nativeSince ?? 0));
                    if (recent && isClaudeSteerInput(o, prompt))
                        return { status: "observed", checkpoint: next, at: Number.isFinite(time) ? time : Date.now() };
                    if (recent && o?.type === "queue-operation") {
                        if (o.operation === "enqueue" && o.content === prompt) {
                            status = "queued";
                            at = Number.isFinite(time) ? time : at;
                        }
                        else if (o.operation === "popAll" && typeof o.content === "string" && o.content.includes(prompt) && status === "queued")
                            return { status: "withdrawn", checkpoint: { ...next, cursor: next.cursor + newline + 1 }, at: Number.isFinite(time) ? time : Date.now() };
                    }
                }
                next.skipping = false;
                start = newline + 1;
            }
            if (start)
                next.cursor += start;
            else if (length === 1024 * 1024) {
                next.cursor += length;
                next.skipping = true;
            }
            else
                break;
        }
        return { status, checkpoint: next, at };
    }
    catch {
        return { status: "unavailable", checkpoint: next };
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
