import type { Hono } from "hono";
import { annotateAgentModels } from "./agent-model.js";
import type { InternalActorAuth } from "./trusted-internal-actor.js";
import type { DB } from "./db.js";
import { archiveTextAccess } from "./path-evidence.js";
import { incognitoPath } from "./ignore.js";
import { isResidentSession } from "./tmux-runtime.js";
import { privateAgent } from "./incognito.js";
import { residentHandles } from "./owner-conversation.js";
import { codexHelperTail } from "./codex-agent-message.js";
import { credentialShaped } from "./wiki-upkeep.js";
import { redactConversationText } from "./conversation-normalize.js";
type Row = Record<string, any>;
const MAX_BYTES = 16 * 1024;
const text = (value: unknown, limit = 500): string | null => {
    if (typeof value !== "string")
        return null;
    const safe = redactConversationText(value).text;
    return (credentialShaped(safe) ? "[REDACTED_CREDENTIAL_TEXT]" : safe).slice(0, limit);
};
const timestamp = (value: unknown): string | null => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const array = (value: string | null): Row[] => {
    try {
        const parsed = JSON.parse(value ?? "null");
        return Array.isArray(parsed) ? parsed.filter(r => r && typeof r === "object") : [];
    }
    catch {
        return [];
    }
};
export function mountAgentActivity(app: Hono, db: DB, authenticate: (c: any) => InternalActorAuth, ownDevices: () => readonly string[] = () => []) {
    app.get("/api/v1/ledger/activity", c => {
        c.header("Cache-Control", "no-store");
        const caller = authenticate(c), devices = ownDevices().map(machine => machine.toLowerCase());
        const ownMachine = (machine: string) => devices.includes(machine.toLowerCase());
        if (!caller.ok)
            return c.json({ error: "ledger: bearer machine token or basic auth required" }, 401);
        if (caller.machine !== null && !ownMachine(caller.machine))
            return c.json({ error: "Activity is limited to Owner's devices or the owner.", reason: "outside_device" }, 403);
        const handle = c.req.query("handle")?.trim().toLowerCase();
        if (!handle || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(handle))
            return c.json({ error: "handle required" }, 400);
        const rawLines = c.req.query("lines") ?? "20";
        if (!/^\d+$/.test(rawLines) || Number(rawLines) < 1 || Number(rawLines) > 50)
            return c.json({ error: "lines must be 1–50" }, 400);
        const lines = Number(rawLines);
        const withheld = (reason: string) => c.json({ handle, withheld: true, reason });
        if (privateAgent(db, handle))
            return withheld("incognito");
        const a = db.prepare(`SELECT a.*,m.id machine_id FROM ledger_agents a
      LEFT JOIN machines m ON m.name=a.machine WHERE a.handle=?`).get(handle) as Row | undefined;
        if (!a)
            return c.json({ error: "unknown handle" }, 404);
        if (a.external || !a.machine_id || !ownMachine(a.machine))
            return withheld("external_agent");
        const residents = residentHandles(db);
        if (residents.includes(handle) || a.session_uuid && (residents.includes(`session:${a.session_uuid.toLowerCase()}`) || db.prepare(`SELECT 1 FROM ledger_agents
        WHERE handle IN (${residents.map(() => "?").join(",")}) AND machine=? AND session_uuid=?`)
            .get(...residents, a.machine, a.session_uuid)))
            return withheld("resident_session");
        if (a.session_uuid && db.prepare("SELECT 1 FROM incognito_chats WHERE machine=? AND session_uuid=?").get(a.machine, a.session_uuid))
            return withheld("incognito");
        if (a.session_uuid && db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_uuid=?").get(a.machine, a.session_uuid))
            return withheld("session_excluded");
        const sessions = db.prepare(`SELECT s.*,p.name project,p.id project_id FROM sessions s
      LEFT JOIN assignments assignment ON assignment.session_id=s.id LEFT JOIN projects p ON p.id=assignment.project_id
      WHERE s.machine_id=? AND s.session_uuid=? AND (? IS NULL OR s.harness=?) ORDER BY s.last_at DESC LIMIT 2`)
            .all(a.machine_id, a.session_uuid, a.harness, a.harness) as Row[];
        if (sessions.length > 1)
            return withheld("ambiguous_session");
        const s = sessions[0];
        if (s) {
            if (incognitoPath(s.cwd))
                return withheld("incognito");
            const access = archiveTextAccess(db, { machineId: a.machine_id, machine: a.machine, harness: s.harness, sessionUuid: a.session_uuid });
            if (!access.allowed)
                return withheld(access.reason);
        }
        const inventory = db.prepare("SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?").get(a.machine) as Row | undefined;
        const observedPanes = array(inventory?.panes_json);
        if (observedPanes.some(p => p.session_uuid === a.session_uuid && p.harness === (s?.harness ?? a.harness) && isResidentSession(p.session)))
            return withheld("resident_session");
        if (s?.tmux_target && isResidentSession(s.tmux_target.split(/[:.]/, 1)[0]))
            return withheld("resident_session");
        let validInventory = false;
        try {
            validInventory = Array.isArray(JSON.parse(inventory?.panes_json ?? "null"));
        }
        catch { }
        const observedAt = timestamp(inventory?.updated_at), now = Date.now();
        const fresh = validInventory && observedAt && Date.parse(observedAt) <= now && Date.parse(observedAt) > now - 90000;
        const panes = observedPanes.filter(p => p.session_uuid === a.session_uuid && p.harness === (s?.harness ?? a.harness));
        const paneState = fresh && a.session_uuid && (s?.harness ?? a.harness) && panes.length <= 1
            ? panes.some(p => !p.dead) ? "alive" : "absent" : "unknown";
        const lastActivity = timestamp(s?.last_at);
        const peers = db.prepare(`SELECT agent.handle,agent.machine,s.cwd FROM ledger_agents agent JOIN machines machine ON machine.name=agent.machine
      LEFT JOIN sessions s ON s.machine_id=machine.id AND s.session_uuid=agent.session_uuid AND (agent.harness IS NULL OR s.harness=agent.harness)
      WHERE agent.handle!='human' AND COALESCE(agent.external,0)=0 AND NOT EXISTS (SELECT 1 FROM incognito_chats i
        WHERE i.handle=agent.handle OR (i.machine=agent.machine AND i.session_uuid=agent.session_uuid))`).all() as Row[];
        const privatePeers = new Set(peers.filter(p => incognitoPath(p.cwd)).map(p => p.handle));
        const internalHandles = JSON.stringify([...new Set(peers.filter(p => ownMachine(p.machine) && !privatePeers.has(p.handle)).map(p => p.handle))]);
        const internal = `SELECT value FROM json_each(@internal)`;
        const sessionAddresses = `SELECT 'session:'||agent.session_uuid FROM ledger_agents agent
      WHERE agent.session_uuid IS NOT NULL AND m.to_addr GLOB 'session:*'
        AND lower(agent.session_uuid)=lower(substr(m.to_addr,length('session:')+1))
      GROUP BY agent.session_uuid
      HAVING COUNT(*)=1 AND MIN(agent.handle IN (${internal}))=1`;
        const readable = `m.from_handle!='human' AND m.to_addr!='human' AND m.from_handle IN (${internal}) AND (m.to_addr IN (${internal}) OR m.to_addr IN (${sessionAddresses})
      OR m.to_addr IN ('all','channel:general')
      OR m.to_addr IN (SELECT 'channel:'||slug FROM ledger_channels)
      OR m.to_addr IN (SELECT 'project:'||id FROM projects)
      OR m.to_addr IN (SELECT 'machine:'||name FROM machines WHERE lower(name) IN (SELECT value FROM json_each(@devices))))`;
        const relevant = `(m.from_handle=@handle OR m.to_addr=@handle OR m.to_addr=@session
      OR m.to_addr IN ('all','channel:general',@machine,@project)
      OR m.to_addr IN (SELECT 'channel:'||channel FROM ledger_channel_members WHERE handle=@handle))`;
        const bindings = { handle, internal: internalHandles, devices: JSON.stringify(devices), session: a.session_uuid ? `session:${a.session_uuid}` : "", machine: `machine:${a.machine}`, project: s?.project_id ? `project:${s.project_id}` : "" };
        const messages = db.prepare(`SELECT m.id,m.from_handle,m.to_addr,m.kind,m.body,m.ts FROM ledger_messages m NOT INDEXED
      WHERE ${relevant} AND ${readable} ORDER BY m.id DESC LIMIT 10`).all(bindings) as Row[];
        const status = db.prepare(`SELECT m.id,m.body,m.ts FROM ledger_messages m
      WHERE m.from_handle=@handle AND m.topic='status' AND ${readable} ORDER BY m.id DESC LIMIT 1`).get({ handle, internal: internalHandles, devices: JSON.stringify(devices) }) as Row | undefined;
        const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
        const cards = hasTable("for_you_questions") ? db.prepare(`SELECT q.id,q.reason,q.state FROM for_you_questions q
      WHERE q.state='open' AND (q.asker=? OR EXISTS (SELECT 1 FROM for_you_askers f WHERE f.question_id=q.id AND f.asker=?)
        OR EXISTS (SELECT 1 FROM for_you_for_agents f WHERE f.question_id=q.id AND f.handle=?)) ORDER BY q.id DESC LIMIT 50`)
            .all(handle, handle, handle) as Row[] : [];
        const delegation = db.prepare(`SELECT COUNT(*) count,
      COALESCE(SUM(parent_handle=?),0) as_parent,COALESCE(SUM(child_handle=?),0) as_child
      FROM delegation_obligations WHERE needs_review=1 AND (parent_handle=? OR child_handle=?)`).get(handle, handle, handle, handle);
        const delegationIds = db.prepare(`SELECT id FROM delegation_obligations
      WHERE needs_review=1 AND (parent_handle=? OR child_handle=?) ORDER BY id DESC LIMIT 50`).all(handle, handle) as {
            id: number;
        }[];
        const liveModel = s ? annotateAgentModels(db, [{ session_id: s.id, last_at: s.last_at, session_uuid: a.session_uuid, machine: a.machine }])[0].model ?? s.model_main : null;
        let tail = array(s?.tail_json).filter(r => typeof r.text === "string" && typeof r.role === "string");
        if (s?.harness === "codex")
            tail = codexHelperTail(tail as {
                role: string;
                text: string;
            }[]);
        const result = {
            who: { handle, name: text(a.display_name, 100), machine: text(a.machine, 100), harness: text(s?.harness ?? a.harness, 40),
                model: text(liveModel, 100), project: text(s?.project, 100), session_uuid: text(a.session_uuid, 80) },
            now: { pane: paneState, since: null, observed_at: observedAt, last_activity: lastActivity,
                active_in_10_min: lastActivity ? Date.parse(lastActivity) <= now && Date.parse(lastActivity) >= now - 600000 : null },
            status: status ? { id: status.id, text: text(status.body), ts: timestamp(status.ts) } : null,
            recent: { reason: s ? null : "session_unknown", items: tail.filter(r => ["assistant", "tool"].includes(r.role)).slice(-lines)
                    .map(r => ({ ts: timestamp(r.ts), role: r.role, text: text(r.text) })) },
            messages: messages.map(m => ({ id: m.id, from: text(m.from_handle, 80), to: text(m.to_addr, 100), kind: text(m.kind, 20), text: text(m.body), ts: timestamp(m.ts) })),
            asks: { for_you: cards.map(q => ({ id: q.id, reason: text(q.reason, 40), state: q.state })), delegation: { ...(delegation as Row), ids: delegationIds.map(r => r.id) } },
            truncated: false,
        };
        while (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) {
            result.truncated = true;
            if (result.recent.items.length)
                result.recent.items.shift();
            else if (result.messages.length)
                result.messages.pop();
            else if (result.asks.for_you.length)
                result.asks.for_you.pop();
            else if (result.asks.delegation.ids.length)
                result.asks.delegation.ids.pop();
            else
                break;
        }
        return c.json(result);
    });
}
