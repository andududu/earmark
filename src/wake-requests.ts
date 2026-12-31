import { runSelfWakePass, SELF_WAKE_GAP_MS } from "./self-wakes.js";
import { ensureSelfWakeSchema } from "./self-wake-state.js";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { ignoredSession } from "./ignore.js";
import { isResidentSession, UUID } from "./tmux-runtime.js";
import { sameConversation } from "./team-space.js";
import { autonomyWakeFence, autonomyWakeLink } from "./autonomy-supervisor.js";
import { DRAFT_FILE, noteDraftCleared } from "./draft-blocks.js";
import { noteNoSession, type NoSessionOptions } from "./no-session.js";
export const HEARTBEAT_DEFAULTS = { enabled: true, idle_minutes: 20, urgent_minutes: 5 } as const;
export type HeartbeatSettings = {
    enabled: boolean;
    idle_minutes: number;
    urgent_minutes: number;
};
export function heartbeatSettings(db: DB): HeartbeatSettings {
    const row = db.prepare("SELECT v FROM meta WHERE k='runtime:heartbeat'").get() as {
        v: string;
    } | undefined;
    let saved: Partial<HeartbeatSettings> = {};
    try {
        saved = row ? JSON.parse(row.v) ?? {} : {};
    }
    catch { }
    return { ...HEARTBEAT_DEFAULTS, ...saved };
}
export function heartbeatOrdinaryMs(settings: HeartbeatSettings): number {
    return Math.max(5, Number(settings.idle_minutes) || HEARTBEAT_DEFAULTS.idle_minutes) * 60000;
}
export const REQUEST_COOLDOWN_MS = 60000;
export const REQUEST_IDLE_MS = 5000;
export const OWNER_WRITING_REMINDER = "Write messages that make sense on their own. Name the topic, use clear language and include enough context for the recipient.";
export const WAKE_HARNESSES: readonly string[] = ["codex", "claude-code", "antigravity"];
export const NUDGE_PROMPT = "Owner nudged you: read your inbox and answer them in your tab";
export const SECOND_PASS_PROMPT = "Before you hand this over, think again. What could be wrong? For each fact: which system holds it, did you read it there, and who owns that data? Has someone already answered? Check the strongest counter-evidence, correct or confirm your answer, and end it with four lines: Checked at the source: / Inferred: / Not checked: / Who owns this data:";
export const secondPassBody = (body: string | undefined) => body === SECOND_PASS_PROMPT || !!body?.startsWith(`${SECOND_PASS_PROMPT}\n\n`);
export const FIXED_WAKE_KINDS = ["nudge", "second_pass"] as const;
export type WakeRequest = {
    id: number;
    from_handle: string;
    to_handle: string;
    machine: string;
    harness: string;
    session_uuid: string;
    message_id: number;
    status: string;
    reason: string;
    expires_at: string;
    kind?: string | null;
};
export type WakeUpdate = {
    id: number;
    status: "pending" | "submitted" | "already_read" | "unavailable" | "unconfirmed";
    reason: string;
    wake_id?: string;
};
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
const REASONS = ["queued", "busy", "scrolling", "stalled", "cooldown", "no_session", "ambiguous", "checking", "already_read", "submitted", "changed", "unconfirmed", "identity_changed", "check_failed", "draft_held", "provider_limit", "quiet_lock"];
const KIND_WORDS: Record<string, string> = { nudge: "Owner's nudge", second_pass: "second pass" };
const REASON_WORDS: Record<string, string> = { busy: "agent busy", scrolling: "somebody is scrolling", quiet_lock: "configured lock held", draft_held: "draft in the composer",
    access_revoked: "machine access revoked", provider_limit: "provider limit", no_session: "no live session", ambiguous: "two panes carry the session", stalled: "reads busy over a finished turn" };
export function wakeLabel(row: {
    id: number;
    kind?: string | null;
    status: string;
    reason: string;
}): string {
    const kind = KIND_WORDS[row.kind ?? ""] ?? "mail";
    return `#${row.id} ${kind} (${row.status}: ${REASON_WORDS[row.reason] ?? row.reason})`;
}
export const ATTEMPT_RECONCILE_MS = 2 * 60000;
const ATTEMPT_MATCH_MS = 15000;
type Agent = {
    handle: string;
    machine: string | null;
    harness: string | null;
    session_uuid: string | null;
    external: number;
};
type Message = {
    id: number;
    from_handle: string;
    to_addr: string;
    kind: string;
    topic: string;
    priority: string;
    body?: string;
    reply_to: number | null;
    root_id: number | null;
};
const residentAgent = (db: DB): Agent | undefined => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
    ? db.prepare("SELECT handle,machine,session_uuid FROM resident_profile WHERE id='resident'").get() as Agent | undefined : undefined;
function wakeable(db: DB, target: Agent, message: Message, sender: Agent | undefined, resident: Agent | undefined): boolean {
    return !(target.external !== 0 || !target.machine || !WAKE_HARNESSES.includes(target.harness ?? "") ||
        !UUID.test(target.session_uuid ?? "") || ["human", "earmark", "all"].includes(target.handle) ||
        target.handle === message.from_handle || (sender?.session_uuid && sender.session_uuid === target.session_uuid) ||
        ignoredSession(db, target.machine, target.session_uuid!) || target.handle === resident?.handle ||
        (resident?.session_uuid && target.machine === resident.machine && target.session_uuid === resident.session_uuid));
}
function insertWake(db: DB, message: Message, target: Agent, kind: "nudge" | "second_pass" | null = null): WakeRequest {
    const now = Date.now(), created = new Date(now).toISOString(), expires = new Date(now + 24 * 3600000).toISOString();
    const initial = (db.prepare("SELECT COALESCE(MAX(id),0) id FROM ledger_messages WHERE ts<?")
        .get(new Date(now - 30 * 60000).toISOString()) as {
        id: number;
    }).id;
    db.prepare("INSERT OR IGNORE INTO ledger_cursors(consumer,last_id) VALUES (?,?)")
        .run(`session:${target.session_uuid}`, Math.min(initial, message.id - 1));
    db.prepare(`INSERT INTO wake_requests(from_handle,to_handle,machine,harness,session_uuid,message_id,created_at,expires_at,updated_at,kind)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(machine,harness,session_uuid,message_id) DO NOTHING`)
        .run(message.from_handle, target.handle, target.machine, target.harness, target.session_uuid, message.id, created, expires, created, kind);
    return db.prepare("SELECT * FROM wake_requests WHERE machine=? AND harness=? AND session_uuid=? AND message_id=?")
        .get(target.machine, target.harness, target.session_uuid, message.id) as WakeRequest;
}
export function queuePlatformWake(db: DB, messageId: number, handle: string): WakeRequest | null {
    const message = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(messageId) as Message | undefined;
    if (!message || message.topic === "status")
        return null;
    const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Agent | undefined;
    if (!target || ![handle, `session:${target.session_uuid}`].includes(message.to_addr) || !wakeable(db, target, message, undefined, residentAgent(db)))
        return null;
    return insertWake(db, message, target);
}
export function queueNudgeWake(db: DB, messageId: number, handle: string): WakeRequest | null {
    const message = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(messageId) as Message | undefined;
    if (!message || message.from_handle !== "human" || message.to_addr !== handle || message.body !== NUDGE_PROMPT)
        return null;
    const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Agent | undefined;
    if (!target || !wakeable(db, target, message, undefined, residentAgent(db)))
        return null;
    return insertWake(db, message, target, "nudge");
}
export function queueSecondPassWake(db: DB, messageId: number, handle: string): WakeRequest | null {
    const message = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(messageId) as Message | undefined;
    if (!message || message.from_handle !== "earmark" || message.to_addr !== handle || !secondPassBody(message.body))
        return null;
    const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Agent | undefined;
    if (!target || !wakeable(db, target, message, undefined, residentAgent(db)))
        return null;
    return insertWake(db, message, target, "second_pass");
}
export function explicitWakeRefusal(db: DB, from: string, to: string): string | null {
    if (from === "human" || to.includes(":"))
        return null;
    const sender = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(from) as Agent | undefined;
    if (sender && sender.external === 0 && sender.machine && !(sender.session_uuid && ignoredSession(db, sender.machine, sender.session_uuid)))
        return null;
    const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(to) as Agent | undefined;
    const probe = { from_handle: from } as Message;
    if (!target || !wakeable(db, target, probe, undefined, residentAgent(db)))
        return null;
    return `@${from} is not a registered agent on this device, so it cannot wake @${to}; nothing was sent. Send as your own registered handle.`;
}
function reportedIdle(db: DB, target: Agent): boolean {
    try {
        const report = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?")
            .get(target.machine) as {
            panes_json: string;
            updated_at: string;
        } | undefined;
        if (!report)
            return false;
        const age = Date.now() - Date.parse(report.updated_at);
        if (!(age >= 0 && age < 90000))
            return false;
        const panes = JSON.parse(report.panes_json);
        if (!Array.isArray(panes))
            return false;
        const matches = panes.filter(p => p?.session_uuid === target.session_uuid);
        const pane = matches[0];
        return matches.length === 1 && pane.harness === target.harness && pane.dead === false &&
            pane.state === "idle" && !isResidentSession(pane.session);
    }
    catch {
        return false;
    }
}
export function queueAutomaticMessageWakes(db: DB, messageId: number, wake?: boolean, receipt?: {
    wake_hint?: string;
}): WakeRequest[] {
    if (wake !== undefined && typeof wake !== "boolean")
        throw new Error("wake must be true or false.");
    if (wake === false || !Number.isSafeInteger(messageId) || messageId < 1)
        return [];
    return db.transaction(() => {
        const message = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(messageId) as Message | undefined;
        if (!message || message.topic === "status")
            return [];
        const human = message.from_handle === "human";
        const sender = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(message.from_handle) as Agent | undefined;
        if (!human && (!sender || sender.external !== 0 || !sender.machine ||
            (sender.session_uuid && ignoredSession(db, sender.machine, sender.session_uuid))))
            return [];
        const resident = residentAgent(db);
        const mentioned = (db.prepare("SELECT handle FROM ledger_mentions WHERE message_id=? ORDER BY handle").all(message.id) as {
            handle: string;
        }[])
            .map(row => row.handle);
        const direct: Agent[] = [];
        if (message.to_addr.startsWith("session:")) {
            const matches = db.prepare("SELECT * FROM ledger_agents WHERE session_uuid=? AND external=0 ORDER BY handle")
                .all(message.to_addr.slice(8)) as Agent[];
            const identities = new Set(matches.map(a => JSON.stringify([a.machine, a.harness, a.session_uuid])));
            if (identities.size === 1)
                direct.push(...matches);
        }
        else {
            const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(message.to_addr) as Agent | undefined;
            if (target)
                direct.push(target);
        }
        const directHandles = new Set(direct.map(a => a.handle));
        const candidates = new Map<string, Agent>();
        const add = (handle: string) => {
            const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Agent | undefined;
            if (target)
                candidates.set(handle, target);
        };
        const actionable = human || message.priority === "attention" || ["question", "instruction"].includes(message.kind);
        if (wake === true || actionable)
            for (const target of direct)
                candidates.set(target.handle, target);
        for (const handle of mentioned)
            add(handle);
        if (wake !== true && message.kind === "answer" && message.reply_to) {
            const parent = db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(message.reply_to) as Message | undefined;
            const reciprocalDirect = parent && directHandles.has(parent.from_handle) &&
                (parent.to_addr === message.from_handle || (sender?.session_uuid && parent.to_addr === `session:${sender.session_uuid}`));
            if (parent && ["question", "instruction"].includes(parent.kind) && (sameConversation(message, parent) || reciprocalDirect)) {
                const muted = db.prepare("SELECT 1 FROM ledger_thread_preferences WHERE root_id=? AND handle=? AND state='mute'")
                    .get(message.root_id ?? parent.root_id ?? parent.id, parent.from_handle);
                if (!muted || directHandles.has(parent.from_handle) || mentioned.includes(parent.from_handle))
                    add(parent.from_handle);
            }
        }
        const requests: WakeRequest[] = [], seen = new Set<string>();
        for (const target of candidates.values()) {
            if (!wakeable(db, target, message, sender, resident))
                continue;
            const identity = JSON.stringify([target.machine, target.harness, target.session_uuid]);
            if (seen.has(identity))
                continue;
            seen.add(identity);
            requests.push(insertWake(db, message, target));
        }
        if (receipt && !human && wake === undefined && !actionable && direct.length === 1) {
            const target = direct[0];
            if (!requests.some(r => r.session_uuid === target.session_uuid) &&
                wakeable(db, target, message, sender, resident) && reportedIdle(db, target)) {
                receipt.wake_hint = `Saved. @${target.handle} was idle at the last check. This ${message.kind} did not request an immediate wake. If they need to act now, send a short follow-up with wake:true referring to message ${message.id}.`;
            }
        }
        return requests;
    })();
}
export function mountWakeRequests(app: Hono, db: DB, auth: Auth, options: NoSessionOptions = {}) {
    ensureSelfWakeSchema(db);
    const base = "/api/v1/ledger/wake-requests";
    const selfWakePass = () => {
        try {
            runSelfWakePass(db);
        }
        catch {
            console.error("earmark self-wakes: pass unavailable; ordinary mail continues");
        }
    };
    const autonomyFenced = (row: WakeRequest): string | null => {
        if (row.status !== "pending")
            return null;
        let linked: boolean;
        try {
            linked = autonomyWakeLink(db, row.id) !== null;
        }
        catch {
            return null;
        }
        if (!linked)
            return null;
        try {
            return autonomyWakeFence(db, row.id);
        }
        catch {
            return "fence_unavailable";
        }
    };
    const cancelFenced = (rows: WakeRequest[]): Set<number> => {
        const cancelled = new Set<number>();
        for (const row of rows) {
            if (!autonomyFenced(row))
                continue;
            db.prepare(`UPDATE wake_requests SET status='unavailable',reason='changed',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id=? AND status='pending'`).run(row.id);
            cancelled.add(row.id);
        }
        return cancelled;
    };
    const expire = () => {
        reconcileAttempts(db);
        db.prepare(`UPDATE wake_requests SET status=CASE WHEN status='attempting' THEN 'unconfirmed' ELSE 'expired' END,
      reason=CASE WHEN status='attempting' THEN 'unconfirmed' ELSE 'expired' END, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE status IN ('pending','attempting') AND expires_at<strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND (status='attempting' OR NOT EXISTS (SELECT 1 FROM self_wakes s WHERE s.wake_request_id=wake_requests.id AND s.state='queued'))`).run();
        db.prepare("DELETE FROM wake_requests WHERE created_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') AND NOT EXISTS (SELECT 1 FROM self_wakes s WHERE s.wake_request_id=wake_requests.id AND s.state='queued')").run();
    };
    const read = (id: number) => db.prepare("SELECT * FROM wake_requests WHERE id=?").get(id) as WakeRequest | undefined;
    app.post(base, async (c) => {
        const caller = auth(c);
        if (!caller.ok)
            return c.json({ error: "auth required" }, 401);
        const b = await c.req.json(), from = String(b.from ?? "").toLowerCase(), to = String(b.to ?? "").toLowerCase();
        const sender = db.prepare("SELECT * FROM ledger_agents WHERE handle=? AND external=0").get(from) as Record<string, any> | undefined;
        const target = db.prepare("SELECT * FROM ledger_agents WHERE handle=? AND external=0").get(to) as Record<string, any> | undefined;
        if (!sender || (caller.machine && sender.machine !== caller.machine) || ignoredSession(db, sender.machine, sender.session_uuid))
            return c.json({ error: "Use your registered agent identity on this device." }, 403);
        if (!target || ignoredSession(db, target.machine, target.session_uuid))
            return c.json({ error: "Agent not found." }, 404);
        if (sender.handle === target.handle || (sender.machine === target.machine && sender.session_uuid === target.session_uuid))
            return c.json({ error: "Wake another agent, not your own session." }, 400);
        if (!WAKE_HARNESSES.includes(target.harness) || !UUID.test(target.session_uuid ?? ""))
            return c.json({ error: "This agent has no supported saved Codex, Claude or Antigravity session." }, 400);
        const resident = residentAgent(db);
        if (resident && (target.handle === resident.handle ||
            (resident.session_uuid && target.machine === resident.machine && target.session_uuid === resident.session_uuid)))
            return c.json({ error: "The resident reads its own inbox through its dispatcher. Send the message; no wake request is needed." }, 400);
        const message = Number.isSafeInteger(b.message_id) ? db.prepare("SELECT * FROM ledger_messages WHERE id=?").get(b.message_id) as Record<string, any> | undefined : undefined;
        if (!message || message.from_handle !== from || message.topic === "status" ||
            (![to, `session:${target.session_uuid}`].includes(message.to_addr) && !db.prepare("SELECT 1 FROM ledger_mentions WHERE message_id=? AND handle=?").get(message.id, to)))
            return c.json({ error: "Send this agent a DM or explicit mention first, then use that message_id." }, 400);
        expire();
        const old = db.prepare("SELECT * FROM wake_requests WHERE machine=? AND harness=? AND session_uuid=? AND message_id=?")
            .get(target.machine, target.harness, target.session_uuid, message.id) as WakeRequest | undefined;
        if (old)
            return c.json({ ok: true, reused: true, request: old });
        const pending = db.prepare("SELECT COUNT(*) n FROM wake_requests WHERE status IN ('pending','attempting') AND (from_handle=? OR (machine=? AND harness=? AND session_uuid=?))")
            .get(from, target.machine, target.harness, target.session_uuid) as {
            n: number;
        };
        if (pending.n >= 20)
            return c.json({ error: "Wake requests are already waiting. Check their status before sending more." }, 429);
        const at = Date.now(), now = new Date(at).toISOString(), expires = new Date(at + 15 * 60000).toISOString();
        const id = Number(db.prepare(`INSERT INTO wake_requests(from_handle,to_handle,machine,harness,session_uuid,message_id,created_at,expires_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(from, to, target.machine, target.harness, target.session_uuid, message.id, now, expires, now).lastInsertRowid);
        return c.json({ ok: true, reused: false, request: read(id) });
    });
    app.get(base + "/pending", c => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        selfWakePass();
        expire();
        db.prepare(`UPDATE wake_requests SET status='unavailable',reason='identity_changed',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE machine=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM ledger_agents a WHERE a.handle=to_handle
        AND a.machine=wake_requests.machine AND a.harness=wake_requests.harness AND a.session_uuid=wake_requests.session_uuid AND a.external=0)`).run(caller.machine);
        const pending = db.prepare(`SELECT r.* FROM wake_requests r JOIN (
      SELECT id,ROW_NUMBER() OVER (PARTITION BY machine,harness,session_uuid ORDER BY id) position
      FROM wake_requests WHERE machine=? AND status='pending'
    ) ranked ON ranked.id=r.id WHERE ranked.position<=20 ORDER BY ranked.position,r.id LIMIT 100`).all(caller.machine) as WakeRequest[];
        const cancelled = cancelFenced(pending);
        return c.json(pending.filter(row => !cancelled.has(row.id)));
    });
    app.post(base + "/claim", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const b = await c.req.json();
        if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 20 || b.ids.some((id: any) => !Number.isSafeInteger(id) || id < 1) || !/^%\d+$/.test(b.pane_id))
            return c.json({ error: "Request IDs and exact pane required." }, 400);
        selfWakePass();
        expire();
        const rows = [...new Set<number>(b.ids)].map(read), first = rows[0];
        if (!first || rows.some(r => !r || r.machine !== caller.machine || r.harness !== first.harness || r.session_uuid !== first.session_uuid))
            return c.json({ error: "Not this device's requests for one session." }, 403);
        const claimed = db.transaction(() => {
            const recent = db.prepare("SELECT MAX(attempted_at) at FROM wake_requests WHERE machine=? AND harness=? AND session_uuid=? AND attempted_at>=?")
                .get(first.machine, first.harness, first.session_uuid, new Date(Date.now() - REQUEST_COOLDOWN_MS).toISOString()) as {
                at: string | null;
            };
            if (recent.at && !(b.follow_up === true && (rows as WakeRequest[]).some(row => row.status === "pending" &&
                ((db.prepare("SELECT ts FROM ledger_messages WHERE id=?").get(row.message_id) as {
                    ts: string;
                } | undefined)?.ts ?? "") > recent.at!)))
                return [];
            const ids: number[] = [], now = new Date().toISOString();
            for (const row of rows as WakeRequest[]) {
                if (row.status !== "pending")
                    continue;
                if (db.prepare("SELECT 1 FROM self_wakes WHERE wake_request_id=? AND closed_since_ms IS NOT NULL").get(row.id))
                    continue;
                if (db.prepare("SELECT 1 FROM self_wakes WHERE wake_request_id=?").get(row.id) &&
                    db.prepare(`SELECT 1 FROM self_wakes s JOIN wake_requests w ON w.id=s.wake_request_id
            WHERE s.handle=? AND w.id!=? AND w.attempted_at>? LIMIT 1`)
                        .get(row.to_handle, row.id, new Date(Date.now() - SELF_WAKE_GAP_MS).toISOString()))
                    continue;
                if (ignoredSession(db, row.machine, row.session_uuid))
                    continue;
                const fence = autonomyFenced(row);
                if (fence) {
                    db.prepare("UPDATE wake_requests SET status='unavailable',reason='changed',updated_at=? WHERE id=? AND status='pending'").run(now, row.id);
                    continue;
                }
                if (!db.prepare("SELECT 1 FROM ledger_agents WHERE handle=? AND machine=? AND harness=? AND session_uuid=? AND external=0").get(row.to_handle, row.machine, row.harness, row.session_uuid)) {
                    db.prepare("UPDATE wake_requests SET status='unavailable',reason='identity_changed',updated_at=? WHERE id=?").run(now, row.id);
                    continue;
                }
                if (db.prepare("SELECT 1 FROM ledger_deliveries WHERE consumer=? AND message_id=?").get(`session:${row.session_uuid}`, row.message_id)) {
                    db.prepare("UPDATE wake_requests SET status='already_read',reason='already_read',updated_at=? WHERE id=?").run(now, row.id);
                    continue;
                }
                if (db.prepare("SELECT 1 FROM self_wakes WHERE wake_request_id=?").get(row.id))
                    db.prepare("UPDATE wake_requests SET expires_at=? WHERE id=?").run(new Date(Date.now() + 24 * 3600000).toISOString(), row.id);
                db.prepare("UPDATE wake_requests SET status='attempting',reason='checking',attempted_at=?,updated_at=?,pane_id=? WHERE id=? AND status='pending'")
                    .run(now, now, b.pane_id, row.id);
                ids.push(row.id);
            }
            return ids;
        })();
        return c.json({ ids: claimed });
    });
    app.post(base + "/report", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        const b = await c.req.json();
        if (!Array.isArray(b.updates) || b.updates.length > 100 || b.updates.some((u: any) => !Number.isSafeInteger(u?.id) ||
            !["pending", "submitted", "already_read", "unavailable", "unconfirmed"].includes(u.status) || !REASONS.includes(u.reason) || (u.wake_id != null && !UUID.test(u.wake_id))))
            return c.json({ error: "Invalid wake request report." }, 400);
        if (b.updates.some((u: WakeUpdate) => { const row = read(u.id); return row && row.machine !== caller.machine; }))
            return c.json({ error: "Not this device's request." }, 403);
        db.transaction(() => {
            for (const u of b.updates as WakeUpdate[]) {
                const prior = u.status === "submitted" || u.status === "unconfirmed" || (u.status === "pending" && u.reason === "changed") ? "attempting" : "pending";
                const noSession = u.status === "pending" && u.reason === "no_session" ? 1 : 0;
                db.prepare(`UPDATE wake_requests SET status=?,reason=?,wake_id=COALESCE(?,wake_id),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          no_session_at=CASE WHEN ? THEN COALESCE(no_session_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ELSE NULL END
          WHERE id=? AND status=? AND (status!=? OR reason!=?)`).run(u.status, u.reason, u.wake_id ?? null, noSession, u.id, prior, u.status, u.reason);
                const now = noSession ? read(u.id) : undefined;
                if (now && now.status === "pending" && now.reason === "no_session") {
                    try {
                        noteNoSession(db, now, Date.now(), options);
                    }
                    catch (error) {
                        console.error("[wake-requests] no_session notice:", error instanceof Error ? error.message.slice(0, 200) : "failed");
                    }
                }
                if (u.status === "pending" && (u.reason === "busy" || u.reason === "draft_held"))
                    db.prepare("UPDATE wake_requests SET busy_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'").run(u.id);
            }
        })();
        return c.json({ ok: true });
    });
    app.post(base + "/draft-cleared", async (c) => {
        const caller = auth(c);
        if (!caller.ok || !caller.machine)
            return c.json({ error: "machine token required" }, 401);
        let b: any;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const count = (n: unknown, max: number) => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= max;
        if (!b || !Array.isArray(b.ids) || !b.ids.length || b.ids.length > 20 || !b.ids.every((id: unknown) => Number.isSafeInteger(id)) ||
            !["cleared", "interrupted"].includes(b.outcome) || typeof b.file !== "string" || b.file.length > 400 || !DRAFT_FILE.test(b.file) ||
            !count(b.lines, 100000) || !count(b.chars, 10000000) || !count(b.minutes, 100000))
            return c.json({ error: "Invalid draft report." }, 400);
        const rows = (b.ids as number[]).map(id => read(id));
        if (rows.some(r => !r || r.machine !== caller.machine))
            return c.json({ error: "Not this device's request." }, 403);
        if (rows.some(r => r!.session_uuid !== rows[0]!.session_uuid || r!.harness !== rows[0]!.harness))
            return c.json({ error: "One session per report." }, 400);
        const message_id = noteDraftCleared(db, rows[0]!, { outcome: b.outcome, file: b.file, lines: b.lines, chars: b.chars, minutes: b.minutes });
        return c.json({ ok: true, message_id });
    });
    app.get(base, c => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        expire();
        const machine = c.req.query("machine"), limit = Math.max(1, Math.min(100, Math.trunc(Number(c.req.query("limit")) || 30)));
        return c.json(db.prepare(`SELECT r.*,CASE WHEN r.from_handle='human' THEN 'Owner' ELSE a.display_name END from_name,b.display_name to_name FROM wake_requests r
      LEFT JOIN ledger_agents a ON a.handle=r.from_handle LEFT JOIN ledger_agents b ON b.handle=r.to_handle
      ${machine ? "WHERE r.machine=?" : ""} ORDER BY r.id DESC LIMIT ?`).all(...(machine ? [machine] : []), limit));
    });
    app.get(base + "/health", c => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        expire();
        const hours = Math.max(1, Math.min(168, Math.trunc(Number(c.req.query("hours")) || 24)));
        return c.json(wakeHealth(db, Date.now(), hours));
    });
    app.get(base + "/:id", c => {
        if (!auth(c).ok)
            return c.json({ error: "auth required" }, 401);
        expire();
        const row = read(Number(c.req.param("id")));
        return row ? c.json(row) : c.json({ error: "Wake request not found." }, 404);
    });
}
export function reconcileAttempts(db: DB, now = Date.now()): number {
    const cutoff = new Date(now - ATTEMPT_RECONCILE_MS).toISOString();
    const rows = db.prepare(`SELECT r.id, w.wake_id, w.submitted_at FROM wake_requests r
    JOIN runtime_wakes w ON w.machine=r.machine AND w.harness=r.harness AND w.session_uuid=r.session_uuid AND w.pane_id=r.pane_id
     AND w.started_at>=r.attempted_at AND julianday(w.started_at)-julianday(r.attempted_at)<=?
    WHERE r.status='attempting' AND r.attempted_at<? AND r.pane_id IS NOT NULL AND (r.wake_id IS NULL OR r.wake_id=w.wake_id)
    ORDER BY r.id, w.started_at`).all(ATTEMPT_MATCH_MS / 86400000, cutoff) as Array<{
        id: number;
        wake_id: string;
        submitted_at: string | null;
    }>;
    const first = new Map<number, {
        wake_id: string;
        submitted_at: string | null;
    }>();
    for (const row of rows)
        if (!first.has(row.id))
            first.set(row.id, row);
    let settled = 0;
    for (const [id, wake] of first) {
        if (!wake.submitted_at)
            continue;
        settled += db.prepare(`UPDATE wake_requests SET status='submitted',reason='submitted',wake_id=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE id=? AND status='attempting'`).run(wake.wake_id, id).changes;
    }
    return settled;
}
const percentile = (values: number[], p: number): number | null => {
    if (!values.length)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
export function wakeHealth(db: DB, now: number, hours: number) {
    const since = new Date(now - hours * 3600000).toISOString();
    const attempted = db.prepare(`SELECT machine, created_at, attempted_at, busy_seen_at FROM wake_requests
    WHERE attempted_at IS NOT NULL AND created_at>=? AND status IN ('submitted','unconfirmed','attempting')`).all(since) as Array<{
        machine: string;
        created_at: string;
        attempted_at: string;
        busy_seen_at: string | null;
    }>;
    const seconds = (a: string, b: string) => Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000);
    const queue = attempted.map(r => seconds(r.created_at, r.attempted_at));
    const ready = attempted.map(r => seconds(r.busy_seen_at && r.busy_seen_at > r.created_at && r.busy_seen_at < r.attempted_at ? r.busy_seen_at : r.created_at, r.attempted_at));
    const states = db.prepare(`SELECT status, reason, COUNT(*) n FROM wake_requests WHERE created_at>=? GROUP BY status, reason ORDER BY n DESC`).all(since) as Array<{
        status: string;
        reason: string;
        n: number;
    }>;
    const stuck = (db.prepare("SELECT COUNT(*) n FROM wake_requests WHERE status='attempting' AND attempted_at<?")
        .get(new Date(now - 10 * 60000).toISOString()) as {
        n: number;
    }).n;
    const stalled = db.prepare(`SELECT machine, to_handle, COUNT(*) n, MIN(created_at) oldest FROM wake_requests
    WHERE status='pending' AND reason IN ('stalled','draft_held') GROUP BY machine, to_handle ORDER BY oldest`).all() as Array<{
        machine: string;
        to_handle: string;
        n: number;
        oldest: string;
    }>;
    const round = (v: number | null) => v === null ? null : Math.round(v);
    return {
        window_hours: hours, attempted: attempted.length,
        queue_seconds: { p50: round(percentile(queue, 50)), p90: round(percentile(queue, 90)) },
        ready_seconds: { p50: round(percentile(ready, 50)), p90: round(percentile(ready, 90)) },
        attempting_over_10_min: stuck, stalled, states,
    };
}
