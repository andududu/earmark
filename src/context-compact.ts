import fs from "node:fs";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { speechModeBusy } from "./resident-speech-lease-state.js";
import { ignoredSession } from "./ignore.js";
import { submitHeartbeat } from "./heartbeat-input.js";
import { savedIdle } from "./runtime.js";
import { TmuxRuntime, UUID, isResidentSession, transcriptFile, type Pane } from "./tmux-runtime.js";
export type ContextCompactConfig = {
    enabled: boolean;
    thresholdTokens: number;
    idleMinutes: number;
    cooldownHours: number;
};
export const CONTEXT_COMPACT_DEFAULTS = { thresholdTokens: 400000, idleMinutes: 10, cooldownHours: 4 } as const;
export function contextCompactConfig(raw: unknown): ContextCompactConfig {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>, D = CONTEXT_COMPACT_DEFAULTS;
    const num = (v: unknown, min: number, max: number, fallback: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : fallback;
    return { enabled: r.enabled === true, thresholdTokens: num(r.thresholdTokens, 100000, 1000000, D.thresholdTokens),
        idleMinutes: num(r.idleMinutes, 2, 120, D.idleMinutes), cooldownHours: num(r.cooldownHours, 1, 48, D.cooldownHours) };
}
export type CompactCandidate = {
    handle: string;
    harness: "claude-code";
    session_uuid: string;
    context_tokens: number;
    transcript_hint: null;
    idle_minutes: number;
};
function ensureSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS context_compact_optout (handle TEXT PRIMARY KEY, reason TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS context_compacts (id INTEGER PRIMARY KEY, machine TEXT NOT NULL, handle TEXT, session_uuid TEXT NOT NULL,
      context_tokens INTEGER, status TEXT NOT NULL, reason TEXT, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS context_compacts_session ON context_compacts(session_uuid, at);`);
}
const has = (db: DB, t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const residentHandle = (db: DB): string | null => has(db, "resident_profile")
    ? (db.prepare("SELECT handle FROM resident_profile WHERE id='resident'").get() as {
        handle: string;
    } | undefined)?.handle ?? null : null;
export function compactCandidates(db: DB, config: ContextCompactConfig, machine: string, now = Date.now()): CompactCandidate[] {
    if (!config.enabled)
        return [];
    ensureSchema(db);
    if (has(db, "resident_voice_calls") && db.prepare("SELECT 1 FROM resident_voice_calls WHERE phase!='closed' LIMIT 1").get())
        return [];
    if (speechModeBusy(db, now))
        return [];
    const resident = residentHandle(db);
    const agents = db.prepare(`SELECT a.handle, a.session_uuid, m.id machine_id FROM ledger_agents a JOIN machines m ON m.name=a.machine
    WHERE lower(a.machine)=lower(?) AND a.external=0 AND a.harness='claude-code' AND a.session_uuid IS NOT NULL`).all(machine) as Array<{
        handle: string;
        session_uuid: string;
        machine_id: number;
    }>;
    const latest = db.prepare(`SELECT ts, input_tokens+cache_read_tokens+cache_w5m_tokens+cache_w1h_tokens ctx FROM events
    WHERE session_id=? AND sidechain=0 ORDER BY ts DESC LIMIT 1`);
    const optedOut = db.prepare("SELECT 1 FROM context_compact_optout WHERE handle=?");
    const recent = db.prepare(`SELECT at FROM context_compacts WHERE lower(session_uuid)=lower(?) AND status IN ('submitted','submission_unconfirmed') ORDER BY at DESC LIMIT 1`);
    let waiting: Set<string> | null | undefined;
    const wakeWaiting = (handle: string) => {
        if (waiting === undefined)
            waiting = has(db, "wake_requests") ? new Set((db.prepare(`SELECT DISTINCT to_handle FROM wake_requests
      WHERE status IN ('pending','attempting','claimed') AND to_handle IS NOT NULL`).all() as {
                to_handle: string;
            }[]).map(r => r.to_handle)) : null;
        return waiting?.has(handle) ?? false;
    };
    const incognito = has(db, "incognito_chats")
        ? new Set((db.prepare("SELECT handle FROM incognito_chats").all() as {
            handle: string;
        }[]).map(r => r.handle)) : new Set<string>();
    const out: CompactCandidate[] = [];
    for (const a of agents) {
        if (!UUID.test(a.session_uuid) || a.handle === resident || optedOut.get(a.handle) || incognito.has(a.handle) || ignoredSession(db, machine, a.session_uuid))
            continue;
        const e = latest.get(`${a.machine_id}:claude-code:${a.session_uuid}`) as {
            ts: string;
            ctx: number;
        } | undefined;
        if (!e || e.ctx <= config.thresholdTokens)
            continue;
        const last = recent.get(a.session_uuid) as {
            at: string;
        } | undefined;
        if (last && (now - Date.parse(last.at) < config.cooldownHours * 3600000 || Date.parse(e.ts) <= Date.parse(last.at)))
            continue;
        if (wakeWaiting(a.handle))
            continue;
        out.push({ handle: a.handle, harness: "claude-code", session_uuid: a.session_uuid.toLowerCase(), context_tokens: e.ctx, transcript_hint: null, idle_minutes: config.idleMinutes });
    }
    return out;
}
const STATUSES = new Set(["submitted", "submission_unconfirmed", "changed", "skipped"]);
export function mountContextCompact(app: Hono, db: DB, deps: {
    machineOf: (c: any) => {
        ok?: boolean;
        machine?: string | null;
    };
    isOwnDevice: (machine: string) => boolean;
    config: () => ContextCompactConfig;
    now?: () => number;
}): void {
    ensureSchema(db);
    const now = () => deps.now?.() ?? Date.now();
    const machineOf = (c: any) => { const a = deps.machineOf(c); return a.ok && a.machine ? a.machine : null; };
    app.get("/api/v1/ledger/context-compact/candidates", c => {
        const machine = machineOf(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const config = deps.config();
        return c.json({ enabled: config.enabled, threshold_tokens: config.thresholdTokens, candidates: compactCandidates(db, config, machine, now()) });
    });
    app.get("/api/v1/ledger/context-compact/eligible", c => {
        const machine = machineOf(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const uuid = (c.req.query("session") ?? "").toLowerCase();
        if (!UUID.test(uuid))
            return c.json({ error: "session is required" }, 400);
        return c.json({ eligible: compactCandidates(db, deps.config(), machine, now()).some(x => x.session_uuid === uuid) });
    });
    app.post("/api/v1/ledger/context-compact/report", async (c) => {
        const machine = machineOf(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        if (!deps.isOwnDevice(machine))
            return c.json({ error: "Only Owner's own devices." }, 403);
        const b = await c.req.json().catch(() => null) as Record<string, unknown> | null;
        const uuid = typeof b?.session_uuid === "string" ? b.session_uuid.toLowerCase() : "";
        if (!UUID.test(uuid) || typeof b?.status !== "string" || !STATUSES.has(b.status))
            return c.json({ error: "session_uuid and a known status are required" }, 400);
        const agent = db.prepare("SELECT handle FROM ledger_agents WHERE lower(session_uuid)=? AND lower(machine)=lower(?)").get(uuid, machine) as {
            handle: string;
        } | undefined;
        if (!agent)
            return c.json({ error: "unknown session on this device" }, 404);
        const tokens = typeof b.context_tokens === "number" && Number.isFinite(b.context_tokens) ? Math.floor(b.context_tokens) : null;
        const reason = typeof b.reason === "string" ? b.reason.slice(0, 200) : null;
        const id = db.prepare("INSERT INTO context_compacts(machine,handle,session_uuid,context_tokens,status,reason,at) VALUES(?,?,?,?,?,?,?)")
            .run(machine, agent.handle, uuid, tokens, b.status, reason, new Date(now()).toISOString()).lastInsertRowid;
        return c.json({ ok: true, id: Number(id) });
    });
    app.post("/api/v1/ledger/context-compact/opt-out", async (c) => {
        const machine = machineOf(c);
        if (!machine)
            return c.json({ error: "machine token required" }, 401);
        const b = await c.req.json().catch(() => null) as Record<string, unknown> | null;
        const handle = typeof b?.handle === "string" ? b.handle : "", session = typeof b?.session === "string" ? b.session.toLowerCase() : "";
        const agent = db.prepare("SELECT handle FROM ledger_agents WHERE handle=? AND lower(session_uuid)=? AND lower(machine)=lower(?)").get(handle, session, machine);
        if (!agent)
            return c.json({ error: "handle and your own registered session on this device are required" }, 403);
        if (b?.opt_out === false)
            db.prepare("DELETE FROM context_compact_optout WHERE handle=?").run(handle);
        else
            db.prepare("INSERT INTO context_compact_optout(handle,reason,at) VALUES(?,?,?) ON CONFLICT(handle) DO UPDATE SET reason=excluded.reason, at=excluded.at")
                .run(handle, typeof b?.reason === "string" ? b.reason.slice(0, 200) : null, new Date(now()).toISOString());
        return c.json({ ok: true, handle, opted_out: b?.opt_out !== false });
    });
    app.get("/api/v1/ledger/context-compact/log", c => {
        if (!machineOf(c))
            return c.json({ error: "machine token required" }, 401);
        return c.json({ compacts: db.prepare("SELECT * FROM context_compacts ORDER BY id DESC LIMIT 100").all(),
            opted_out: db.prepare("SELECT handle,reason,at FROM context_compact_optout ORDER BY handle").all() });
    });
}
export function compactPrompt(transcript: string): string {
    return "/compact Keep: the original instruction and who gave it (Owner's words exactly), every later correction, decisions and why, " +
        "what is committed, pushed and merged (branches, SHAs), open questions, who you report to, and your next step. " +
        `End the summary with: "Full transcript of this conversation: ${transcript} - search it (grep -n '<term>' <file> | cut -c1-300) before redoing work or saying there is no record."`;
}
export function isCompactPrompt(text: string): boolean {
    const command = /^\s*<command-name>\/compact<\/command-name>\s*<command-message>compact<\/command-message>\s*<command-args>([^]*)<\/command-args>\s*$/.exec(text);
    const typed = command ? `/compact ${command[1]}` : text;
    const [open, close] = compactPrompt("\0").split("\0");
    if (typed.length <= open.length + close.length || !typed.startsWith(open) || !typed.endsWith(close))
        return false;
    const transcript = typed.slice(open.length, typed.length - close.length);
    return !/[\r\n]/.test(transcript) && compactPrompt(transcript) === typed;
}
export function compactAccepted(file: string): () => boolean {
    const original = fs.statSync(file);
    return () => {
        const stat = fs.statSync(file);
        if (stat.ino !== original.ino || stat.size <= original.size)
            return false;
        const length = Math.min(stat.size - original.size, 8 * 1024 * 1024), fd = fs.openSync(file, "r");
        try {
            const buffer = Buffer.alloc(length);
            fs.readSync(fd, buffer, 0, length, original.size);
            return buffer.toString("utf8").split("\n").slice(0, -1).some(line => {
                let o: any;
                try {
                    o = JSON.parse(line);
                }
                catch {
                    return false;
                }
                if (o?.type !== "user" || o.isSidechain)
                    return false;
                if (o.isCompactSummary === true)
                    return true;
                const content = o.message?.content, text = typeof content === "string" ? content
                    : Array.isArray(content) ? content.map((p: any) => typeof p?.text === "string" ? p.text : "").join("") : "";
                return /<command-name>\/compact<\/command-name>/.test(text);
            });
        }
        finally {
            fs.closeSync(fd);
        }
    };
}
const lockHeld = (file: string): boolean => {
    const p = file.startsWith("~/") ? `${process.env.HOME ?? ""}/${file.slice(2)}` : file;
    try {
        fs.lstatSync(p);
        return true;
    }
    catch (error) {
        return (error as {
            code?: string;
        }).code !== "ENOENT";
    }
};
export type CompactPassOptions = {
    runtime?: TmuxRuntime;
    locks?: string[];
    fetch?: typeof fetch;
    isSavedIdle?: typeof savedIdle;
    transcript?: typeof transcriptFile;
    lockHeld?: (file: string) => boolean;
    submit?: typeof submitHeartbeat;
    accepted?: typeof compactAccepted;
    confirmPolls?: number;
    confirmMs?: number;
    sleep?: (ms: number) => Promise<void>;
};
let running = false;
export function clearOwnText(runtime: TmuxRuntime, id: string, prompt: string, same: () => boolean): "cleared" | "kept" | "not_ours" {
    try {
        if (!same() || !runtime.composerContains(id, prompt))
            return "not_ours";
        runtime.run(["send-keys", "-t", id, "-N", String(Array.from(prompt).length), "BSpace"]);
        return "cleared";
    }
    catch {
        return "kept";
    }
}
export async function runContextCompactPass(hub: string, token: string, options: CompactPassOptions = {}): Promise<string> {
    if (running)
        return "busy";
    running = true;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const request = (url: string, init: RequestInit = {}) => (options.fetch ?? fetch)(hub + url, { ...init, headers, signal: AbortSignal.timeout(5000) });
    const report = (session_uuid: string, status: string, reason: string, context_tokens: number) => request("/api/v1/ledger/context-compact/report", { method: "POST", body: JSON.stringify({ session_uuid, status, reason, context_tokens }) }).catch(() => undefined);
    try {
        const response = await request("/api/v1/ledger/context-compact/candidates");
        if (!response.ok)
            return "check_failed";
        const body = await response.json() as {
            enabled?: boolean;
            candidates?: CompactCandidate[];
        };
        if (!body.enabled || !body.candidates?.length)
            return "none";
        const held = options.lockHeld ?? lockHeld;
        if ((options.locks ?? []).some(lock => held(lock)))
            return "quiet_lock";
        const runtime = options.runtime ?? new TmuxRuntime();
        const panes = runtime.panes();
        for (const candidate of body.candidates) {
            if (candidate.harness !== "claude-code" || !UUID.test(candidate.session_uuid))
                continue;
            const matches = panes.filter(p => !p.dead && p.harness === "claude-code" && p.session_uuid.toLowerCase() === candidate.session_uuid);
            if (matches.length !== 1)
                continue;
            const pane: Pane = matches[0];
            if (!pane.heartbeat || isResidentSession(pane.session))
                continue;
            const idleMs = Math.max(2, candidate.idle_minutes) * 60000;
            if (!runtime.idle(pane.id, pane.harness) || !(options.isSavedIdle ?? savedIdle)(pane.harness, candidate.session_uuid, idleMs))
                continue;
            const file = (options.transcript ?? transcriptFile)(pane.harness, candidate.session_uuid);
            if (!file)
                continue;
            const same = () => runtime.panes().some(p => p.id === pane.id && p.pid === pane.pid && !p.dead && p.heartbeat &&
                p.session_uuid.toLowerCase() === candidate.session_uuid) && (options.isSavedIdle ?? savedIdle)(pane.harness, candidate.session_uuid, idleMs);
            const prompt = compactPrompt(file), acknowledged = (options.accepted ?? compactAccepted)(file);
            const eligible = async () => {
                try {
                    const r = await request(`/api/v1/ledger/context-compact/eligible?session=${encodeURIComponent(candidate.session_uuid)}`);
                    return r.ok && (await r.json() as {
                        eligible?: unknown;
                    }).eligible === true;
                }
                catch {
                    return false;
                }
            };
            if (!(await eligible()))
                continue;
            let typed = false;
            const local = () => same() && !(options.locks ?? []).some(lock => held(lock));
            const result = await (options.submit ?? submitHeartbeat)(runtime, pane.id, prompt, {
                unchanged: () => {
                    if (!local())
                        return false;
                    if (!typed) {
                        if (!runtime.idle(pane.id, pane.harness))
                            return false;
                        typed = true;
                    }
                    return true;
                },
                accepted: acknowledged,
                beforeEnter: async () => (await eligible()) && local() && runtime.composerContains(pane.id, prompt),
                ...(options.sleep ? { sleep: options.sleep } : {}),
            });
            let note = `pane ${pane.id}`, status: string = result;
            if (result === "submission_unconfirmed") {
                const seen = acknowledged;
                for (let i = 0; i < (options.confirmPolls ?? 60); i++) {
                    try {
                        if (seen()) {
                            status = "submitted";
                            note += "; confirmed after compaction";
                            break;
                        }
                    }
                    catch { }
                    await new Promise(r => setTimeout(r, options.confirmMs ?? 2000));
                }
            }
            if (result === "changed")
                note += `; ${clearOwnText(runtime, pane.id, prompt, same)}`;
            await report(candidate.session_uuid, status, note, candidate.context_tokens);
            return status;
        }
        return "no_idle_pane";
    }
    catch {
        return "error";
    }
    finally {
        running = false;
    }
}
