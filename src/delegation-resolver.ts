import type { DB } from "./db.js";
import { detachedEdgeSql } from "./launch-parents.js";
import { isResultAddressedTo } from "./result-address.js";
import { resultHash, BINDING_FIELDS, type AutonomyRef, type BindingField, type DelegationAuthority, type DelegationResolution, type NativeBindingSnapshot } from "./delegation-completions.js";
const DELEGATING_KINDS = new Set(["question", "instruction"]);
export function isCheckinRequest(db: DB, requestId: number): boolean {
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fleet_checkin_asks'").get())
            return false;
        return !!db.prepare("SELECT 1 FROM fleet_checkin_asks WHERE message_id=? LIMIT 1").get(requestId);
    }
    catch {
        return false;
    }
}
export const LAUNCH_ONLY_NOTE = "For a launch-only task, one saved direct message with the result is enough. No second message is needed. The parent still reviews the work manually.";
export function launchOnlyReport(db: DB, child: string, parent: string, resultId: number): boolean {
    if (child === parent || !isResultAddressedTo(db, parent, resultId))
        return false;
    const rows = db.prepare(`SELECT l.created_at, a.session_uuid AS child_session,
      (p.kind='agent' AND p.handle=b.handle AND p.session_uuid=lower(b.session_uuid)
        AND p.machine=b.machine AND b.harness IS NOT NULL AND (p.harness IS NULL OR p.harness=b.harness)
        AND l.harness=a.harness AND l.status='launched' AND l.resume_uuid IS NULL
        AND l.copy_source_uuid IS NULL AND l.no_prompt=0 AND length(trim(l.prompt))>0
        AND julianday(l.created_at)<=julianday(p.child_observed_at)
        AND julianday(p.child_observed_at)<=julianday(m.ts)
        AND NOT ${detachedEdgeSql()}
        AND NOT EXISTS(SELECT 1 FROM launch_parent_names n WHERE n.launch_id=p.launch_id)
      ) AS eligible
    FROM ledger_messages m
    JOIN ledger_agents a ON a.handle=m.from_handle AND a.external=0
    JOIN ledger_agents b ON b.handle=m.to_addr AND b.external=0
    JOIN launch_parents p ON p.child_session_uuid=lower(a.session_uuid)
    JOIN launches l ON l.id=p.launch_id AND l.machine=a.machine
    WHERE m.id=? AND m.from_handle=? AND m.to_addr=? AND m.reply_to IS NULL
      AND m.topic='message' AND m.kind IN ('note','answer')
    LIMIT 2`).all(resultId, child, parent) as {
        created_at: string;
        child_session: string;
        eligible: number | null;
    }[];
    if (rows.length !== 1 || rows[0].eligible !== 1)
        return false;
    return !db.prepare(`SELECT 1 FROM ledger_messages q
    WHERE q.from_handle=? AND q.ts>=? AND q.id<? AND q.kind IN ('question','instruction')
      AND (q.to_addr IN (?,?) OR EXISTS (
        SELECT 1 FROM ledger_mentions x WHERE x.message_id=q.id AND x.handle=?))
    LIMIT 1`).get(parent, rows[0].created_at, resultId, child, "session:" + rows[0].child_session.toLowerCase(), child);
}
export interface ResidentBinding {
    launchId: number | null;
    incarnation: string | null;
}
export interface LedgerResolverOptions {
    autonomyRef?(ref: {
        parentHandle: string;
        childHandle: string;
    }): {
        ref: AutonomyRef | null;
        absenceProven: boolean;
    };
    sameEnrolment?(frozen: AutonomyRef | null, current: AutonomyRef | null): boolean;
    residentBinding?(handle: string): ResidentBinding | null;
}
interface AgentRow {
    machine: string | null;
    harness: string | null;
    session_uuid: string | null;
}
interface MessageRow {
    id: number;
    from_handle: string;
    to_addr: string;
    kind: string;
    reply_to: number | null;
    body: string;
    ts: string;
}
export function sessionOnlyBinding(snapshot: NativeBindingSnapshot): boolean {
    return !(snapshot?.verified ?? []).includes("incarnation");
}
const unqualified = (reason: string): DelegationResolution => ({ kind: "unqualified", reason });
export function ledgerDelegationAuthority(db: DB, options: LedgerResolverOptions = {}): DelegationAuthority {
    const message = (id: number) => db.prepare("SELECT id, from_handle, to_addr, kind, reply_to, body, ts FROM ledger_messages WHERE id=?")
        .get(id) as MessageRow | undefined;
    const bindingFor = (handle: string): NativeBindingSnapshot | {
        incomplete: "not_registered" | "binding_incomplete";
    } => {
        const row = db.prepare("SELECT machine, harness, session_uuid FROM ledger_agents WHERE handle=?")
            .get(handle) as AgentRow | undefined;
        if (!row)
            return { incomplete: "not_registered" };
        if (!row.machine || !row.harness || !row.session_uuid)
            return { incomplete: "binding_incomplete" };
        const verified: BindingField[] = ["machine"], attested: BindingField[] = ["harness", "sessionUuid"];
        const resident = options.residentBinding?.(handle) ?? null;
        const launchId = resident && Number.isSafeInteger(resident.launchId) ? resident.launchId : null;
        const incarnation = resident && typeof resident.incarnation === "string" && resident.incarnation ? resident.incarnation : null;
        if (launchId !== null)
            verified.push("launchId");
        if (incarnation !== null)
            verified.push("incarnation");
        return { machine: row.machine, harness: row.harness, sessionUuid: row.session_uuid, launchId, incarnation, verified, attested };
    };
    const snapshot = (handle: string): NativeBindingSnapshot | null => {
        const found = bindingFor(handle);
        return "incomplete" in found ? null : found;
    };
    return {
        resolveDelegation({ parentHandle, childHandle, resultMessageId }): DelegationResolution {
            const result = message(resultMessageId);
            if (!result)
                return unqualified("result_not_found");
            if (result.from_handle !== childHandle)
                return unqualified("result_author_mismatch");
            if (!isResultAddressedTo(db, parentHandle, result.id))
                return unqualified("result_not_addressed_to_parent");
            if (result.reply_to === null)
                return unqualified("result_has_no_request");
            const request = message(result.reply_to);
            if (!request)
                return unqualified("request_not_found");
            if (request.from_handle !== parentHandle)
                return unqualified("request_author_mismatch");
            if (!DELEGATING_KINDS.has(request.kind))
                return unqualified("request_is_not_a_delegation");
            if (isCheckinRequest(db, request.id))
                return unqualified("request_is_a_checkin");
            if (!isResultAddressedTo(db, childHandle, request.id))
                return unqualified("request_not_addressed_to_child");
            const parent = bindingFor(parentHandle);
            if ("incomplete" in parent)
                return unqualified(`parent_${parent.incomplete}`);
            const child = bindingFor(childHandle);
            if ("incomplete" in child)
                return unqualified(`child_${child.incomplete}`);
            let autonomy: AutonomyRef | null = null;
            if (options.autonomyRef) {
                const answer = options.autonomyRef({ parentHandle, childHandle });
                if (!answer || typeof answer !== "object")
                    return unqualified("autonomy_unprovable");
                if (!answer.ref && answer.absenceProven !== true)
                    return unqualified("autonomy_unprovable");
                autonomy = answer.ref ?? null;
            }
            return {
                kind: "resolved",
                relation: {
                    parent, child,
                    parentRequestId: request.id,
                    parentRequestHash: resultHash({ messageId: request.id, fromHandle: request.from_handle, ts: request.ts, body: request.body }),
                    result: {
                        messageId: result.id,
                        hash: resultHash({ messageId: result.id, fromHandle: result.from_handle, ts: result.ts, body: result.body }),
                        fromHandle: result.from_handle,
                        ts: result.ts,
                    },
                    autonomy,
                },
            };
        },
        currentParent: snapshot,
        ...(options.sameEnrolment ? { sameEnrolment: options.sameEnrolment } : {}),
    };
}
export { BINDING_FIELDS };
