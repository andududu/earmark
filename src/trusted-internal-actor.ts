import type { DB } from "./db.js";
import { incognitoPath } from "./ignore.js";
import { sessionPathExcluded, sessionPathObservations } from "./path-evidence.js";
import { UUID } from "./tmux-runtime.js";
import type { Harness } from "./types.js";
import { residentHandles } from "./owner-conversation.js";
export type InternalActorAuth = {
    ok: boolean;
    machine: string | null;
};
export type InternalActorClaim = {
    from?: unknown;
    session?: unknown;
};
export type TrustedInternalActor = Readonly<{
    kind: "internal";
    machine: string;
    handle: string;
    session: string;
    harness: Harness;
    proven: readonly [
        "machine"
    ];
    claimed: readonly [
        "handle",
        "session",
        "harness"
    ];
}>;
export type InternalActorRefusal = "machine_token_required" | "machine_not_allowed" | "invalid_claim" | "invalid_handle" | "invalid_session" | "not_registered" | "external_agent" | "guest_linked_agent" | "registration_incomplete" | "machine_mismatch" | "session_mismatch" | "harness_mismatch" | "session_excluded" | "incognito_session" | "binding_changed" | "resident_identity" | "system_sender" | "system_senders_required";
export type InternalActorResolution = {
    ok: true;
    actor: TrustedInternalActor;
} | {
    ok: false;
    reason: InternalActorRefusal;
};
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const RESERVED = new Set(["human", "siteowner", "earmark", "all"]);
const SYSTEM_SENDERS = new Set(["call-voice", "fleet-checkin", "resident-health-guard"]);
const HARNESSES: readonly string[] = ["claude-code", "codex", "opencode", "openclaw", "antigravity", "api"];
const refused = (reason: InternalActorRefusal): InternalActorResolution => ({ ok: false, reason });
const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function resolveTrustedInternalActor(db: DB, auth: InternalActorAuth, ownDevices: readonly string[], claim: InternalActorClaim, systemSenders: readonly string[]): InternalActorResolution {
    if (!auth.ok || !auth.machine)
        return refused("machine_token_required");
    if (!ownDevices.some(device => device.toLowerCase() === auth.machine!.toLowerCase()))
        return refused("machine_not_allowed");
    if (!Array.isArray(systemSenders))
        return refused("system_senders_required");
    if (!claim || typeof claim !== "object" || Array.isArray(claim) || Object.keys(claim).some(k => !["from", "session"].includes(k)))
        return refused("invalid_claim");
    const handle = typeof claim.from === "string" ? claim.from.toLowerCase() : "";
    if (!HANDLE.test(handle) || RESERVED.has(handle))
        return refused("invalid_handle");
    const session = typeof claim.session === "string" ? claim.session.toLowerCase() : "";
    if (!UUID.test(session))
        return refused("invalid_session");
    const resident = residentHandles(db);
    if (resident.includes(handle) || resident.includes(`session:${session}`))
        return refused("resident_identity");
    if (SYSTEM_SENDERS.has(handle) || systemSenders.some(sender => sender.toLowerCase() === handle))
        return refused("system_sender");
    const agent = db.prepare("SELECT machine,session_uuid,harness,external FROM ledger_agents WHERE handle=?").get(handle) as {
        machine: string | null;
        session_uuid: string | null;
        harness: string | null;
        external: number | null;
    } | undefined;
    if (!agent)
        return refused("not_registered");
    if (agent.external !== 0)
        return refused("external_agent");
    if (hasTable(db, "access_tokens") && db.prepare("SELECT 1 FROM access_tokens WHERE agent_handle=? LIMIT 1").get(handle))
        return refused("guest_linked_agent");
    if (!agent.machine || !agent.session_uuid || !UUID.test(agent.session_uuid) || !agent.harness)
        return refused("registration_incomplete");
    if (agent.machine !== auth.machine)
        return refused("machine_mismatch");
    if (agent.session_uuid.toLowerCase() !== session)
        return refused("session_mismatch");
    if (!HARNESSES.includes(agent.harness))
        return refused("harness_mismatch");
    if (db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND lower(session_uuid)=? LIMIT 1").get(auth.machine, session))
        return refused("session_excluded");
    if (hasTable(db, "incognito_chats") && db.prepare("SELECT 1 FROM incognito_chats WHERE handle=? OR (machine=? AND lower(session_uuid)=?) LIMIT 1").get(handle, auth.machine, session))
        return refused("incognito_session");
    const sessions = db.prepare(`SELECT s.id,s.machine_id,s.harness,s.cwd FROM sessions s JOIN machines m ON m.id=s.machine_id
    WHERE m.name=? AND lower(s.session_uuid)=?`).all(auth.machine, session) as {
        id: string;
        machine_id: number;
        harness: string;
        cwd: string | null;
    }[];
    for (const observed of sessions) {
        const key = observed.id.slice(String(observed.machine_id).length + 1);
        const paths = sessionPathObservations(db, observed.machine_id, key);
        if (incognitoPath(observed.cwd) || paths.some(p => incognitoPath(p.originalPath) || incognitoPath(p.canonicalPath)))
            return refused("incognito_session");
        if (sessionPathExcluded(db, observed.machine_id, auth.machine, key, observed.cwd))
            return refused("session_excluded");
        if (observed.harness !== agent.harness)
            return refused("harness_mismatch");
    }
    return { ok: true, actor: Object.freeze({ kind: "internal", machine: auth.machine, handle, session,
            harness: agent.harness as Harness, proven: Object.freeze(["machine"] as const),
            claimed: Object.freeze(["handle", "session", "harness"] as const) }) };
}
export function recheckTrustedInternalActor(db: DB, authenticate: () => InternalActorAuth, ownDevices: () => readonly string[], expected: TrustedInternalActor, systemSenders: () => readonly string[]): InternalActorResolution {
    const current = resolveTrustedInternalActor(db, authenticate(), ownDevices(), { from: expected.handle, session: expected.session }, systemSenders());
    if (!current.ok)
        return current;
    const actor = current.actor;
    return actor.machine === expected.machine && actor.handle === expected.handle && actor.session === expected.session && actor.harness === expected.harness
        ? current : refused("binding_changed");
}
