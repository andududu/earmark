import type { Hono } from "hono";
import type { DB } from "./db.js";
import { DelegationError, DISPOSITIONS, ensureDelegationSchema, dueNudges, needsReview, obligationFor, outstanding, recordReportedResult, unprovenBindingFields, type Disposition, type NativeBindingSnapshot, type Obligation, type ObligationKey, type DelegationAuthority, disposeObligation, MAX_PAGE, } from "./delegation-completions.js";
import { isCheckinRequest, LAUNCH_ONLY_NOTE, launchOnlyReport, ledgerDelegationAuthority } from "./delegation-resolver.js";
type Auth = (c: any) => {
    ok: boolean;
    machine: string | null;
};
export interface DelegationApiOptions {
    authority?: (db: DB) => DelegationAuthority;
    nudgeMinimumAgeMs?: number;
    now?: () => number;
}
interface Caller {
    handle: string;
    machine: string;
    binding: NativeBindingSnapshot;
    unproven: ReturnType<typeof unprovenBindingFields>;
}
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SESSION = /^[0-9a-fA-F-]{36}$/;
const snake = (o: Obligation) => ({
    id: o.id, parent_handle: o.parentHandle, child_handle: o.childHandle,
    parent_request_id: o.parentRequestId, parent_request_hash: o.parentRequestHash,
    result_message_id: o.resultMessageId, result_hash: o.resultHash,
    result_from_handle: o.resultFromHandle, result_ts: o.resultTs,
    autonomy: o.autonomy, needs_review: o.needsReview, disposition: o.disposition,
    stale_reason: o.staleReason, reviewed_at: o.reviewedAt, revision: o.revision,
    reported_at: o.reportedAt,
    unproven_binding: o.unprovenBinding,
    parent_binding: o.parent, child_binding: o.child,
});
export function mountDelegation(app: Hono, db: DB, auth: Auth, options: DelegationApiOptions = {}): void {
    ensureDelegationSchema(db);
    const now = options.now ?? Date.now;
    const authorityFor = options.authority ?? ((d: DB) => ledgerDelegationAuthority(d));
    const authority = () => authorityFor(db);
    const BASE = "/api/v1/ledger/delegation";
    const refuse = (c: any, status: number, reason: string, extra: Record<string, unknown> = {}) => c.json({ error: reason, ...extra }, status);
    const callerFrom = (c: any, handle: unknown, session: unknown): {
        ok: true;
        caller: Caller;
    } | {
        ok: false;
        status: number;
        reason: string;
    } => {
        const verdict = auth(c);
        if (!verdict.ok || !verdict.machine)
            return { ok: false, status: 401, reason: "This surface needs a valid machine token." };
        const machine = verdict.machine;
        if (typeof handle !== "string" || !HANDLE.test(handle))
            return { ok: false, status: 400, reason: "Send your agent handle." };
        if (typeof session !== "string" || !SESSION.test(session))
            return { ok: false, status: 403, reason: "This action needs your session UUID as well as the machine token: a machine token is shared by every agent on the machine. The session UUID names which registered agent you claim to be; it is not a secret, so it is recorded as a registry claim, not proof of the caller." };
        const row = db.prepare("SELECT handle, machine, harness, session_uuid FROM ledger_agents WHERE handle=?")
            .get(handle) as {
            machine: string | null;
            harness: string | null;
            session_uuid: string | null;
        } | undefined;
        if (!row)
            return { ok: false, status: 404, reason: `No agent is registered as ${handle}.` };
        if (!row.machine || !row.harness || !row.session_uuid)
            return { ok: false, status: 409, reason: `The registry has an incomplete binding for ${handle}, so this caller cannot be qualified at all. Register machine, harness and session before using this surface.` };
        if (row.session_uuid.toLowerCase() !== session.toLowerCase())
            return { ok: false, status: 403, reason: `That session UUID is not the one registered for ${handle}.` };
        if (row.machine !== machine)
            return { ok: false, status: 403, reason: `${handle} is registered on ${row.machine}, and this token proves ${machine}.` };
        const binding: NativeBindingSnapshot = { machine: row.machine, harness: row.harness,
            sessionUuid: row.session_uuid, launchId: null, incarnation: null,
            verified: ["machine"], attested: ["harness", "sessionUuid"] };
        return { ok: true, caller: { handle, machine, binding, unproven: unprovenBindingFields(binding) } };
    };
    const sameCaller = (c: any, expected: Caller, handle: string, session: unknown): boolean => {
        const again = callerFrom(c, handle, session);
        if (!again.ok)
            return false;
        const now = again.caller;
        return now.handle === expected.handle
            && now.machine === expected.machine
            && now.binding.sessionUuid === expected.binding.sessionUuid
            && now.binding.harness === expected.binding.harness;
    };
    const machineOf = (c: any): {
        ok: true;
        machine: string;
    } | {
        ok: false;
        response: Response;
    } => {
        const verdict = auth(c);
        if (!verdict.ok || !verdict.machine)
            return { ok: false, response: refuse(c, 401, "This surface needs a machine token.") };
        return { ok: true, machine: verdict.machine };
    };
    const body = async (c: any) => {
        const parsed = await c.req.json().catch(() => null);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new DelegationError("Send a JSON object.", "invalid");
        return parsed as Record<string, unknown>;
    };
    const failed = (c: any, e: unknown) => {
        if (e instanceof DelegationError) {
            const status = e.code === "not_found" ? 404 : e.code === "conflict" ? 409
                : e.code === "invalid" ? 400 : e.code === "rebound" || e.code === "stale_source" ? 409 : 422;
            return refuse(c, status, e.message, { code: e.code });
        }
        throw e;
    };
    const paging = (c: any) => {
        const limit = Number(c.req.query("limit") ?? "");
        const after = Number(c.req.query("after") ?? "");
        return {
            ...(Number.isSafeInteger(limit) && limit > 0 ? { limit: Math.min(limit, MAX_PAGE) } : {}),
            ...(Number.isSafeInteger(after) && after > 0 ? { after } : {}),
        };
    };
    app.post(`${BASE}/results`, async (c) => {
        const m = machineOf(c);
        if (!m.ok)
            return m.response;
        let input: Record<string, unknown>;
        try {
            input = await body(c);
        }
        catch (e) {
            return failed(c, e);
        }
        const found = callerFrom(c, input.child_handle, input.session);
        if (!found.ok)
            return refuse(c, found.status, found.reason);
        const parentHandle = input.parent_handle;
        if (typeof parentHandle !== "string" || !HANDLE.test(parentHandle))
            return refuse(c, 400, "Send the parent_handle this result answers.");
        const resultMessageId = input.result_message_id;
        if (!Number.isSafeInteger(resultMessageId) || (resultMessageId as number) < 1)
            return refuse(c, 400, "Send the ledger message id of the result.");
        const replyTo = (db.prepare("SELECT reply_to FROM ledger_messages WHERE id=?").get(resultMessageId) as {
            reply_to: number | null;
        } | undefined)?.reply_to;
        if (typeof replyTo === "number" && isCheckinRequest(db, replyTo))
            return c.json({ ok: true, recorded: false, reason: "checkin_answer",
                note: "This answers a fleet check-in. The answer in its thread is all it needs; there is no delegated result to register." });
        if (replyTo === null && launchOnlyReport(db, found.caller.handle, parentHandle, resultMessageId as number))
            return c.json({ ok: true, recorded: false, reason: "launch_only",
                note: LAUNCH_ONLY_NOTE + " No review was queued or accepted." });
        try {
            const obligation = recordReportedResult(db, authority(), { parentHandle, childHandle: found.caller.handle, resultMessageId: resultMessageId as number }, { guard: () => sameCaller(c, found.caller, found.caller.handle, input.session) });
            return c.json({ ok: true, receipt: snake(obligation), qualified_on: found.caller.binding.verified,
                attested_by_registry: found.caller.binding.attested });
        }
        catch (e) {
            return failed(c, e);
        }
    });
    app.get(`${BASE}/receipts/:id`, (c) => {
        const m = machineOf(c);
        if (!m.ok)
            return m.response;
        const id = Number(c.req.param("id"));
        if (!Number.isSafeInteger(id) || id < 1)
            return refuse(c, 400, "That is not an obligation id.");
        const row = db.prepare("SELECT parent_handle, child_handle, parent_request_id, result_message_id, result_hash FROM delegation_obligations WHERE id=?")
            .get(id) as ObligationKey & Record<string, unknown> | undefined;
        const key = row ? {
            parentHandle: (row as any).parent_handle, childHandle: (row as any).child_handle,
            parentRequestId: (row as any).parent_request_id, resultMessageId: (row as any).result_message_id,
            resultHash: (row as any).result_hash,
        } : null;
        const obligation = key ? obligationFor(db, key) : null;
        if (!obligation)
            return refuse(c, 404, "No such obligation.");
        if (obligation.parent.machine !== m.machine && obligation.child.machine !== m.machine)
            return refuse(c, 403, "That obligation belongs to agents on another machine.");
        return c.json({ receipt: snake(obligation) });
    });
    for (const [path, read] of [["review", needsReview], ["outstanding", outstanding]] as const) {
        app.get(`${BASE}/${path}`, (c) => {
            const m = machineOf(c);
            if (!m.ok)
                return m.response;
            const found = callerFrom(c, c.req.query("parent_handle"), c.req.query("session"));
            if (!found.ok)
                return refuse(c, found.status, found.reason);
            const page = read(db, found.caller.handle, paging(c));
            return c.json({
                rows: page.rows.map(snake), next_after: page.nextAfter,
                qualified_on: found.caller.binding.verified,
                attested_by_registry: found.caller.binding.attested,
                unproven_for_caller: found.caller.unproven,
            });
        });
    }
    app.post(`${BASE}/disposition`, async (c) => {
        const m = machineOf(c);
        if (!m.ok)
            return m.response;
        let input: Record<string, unknown>;
        try {
            input = await body(c);
        }
        catch (e) {
            return failed(c, e);
        }
        const found = callerFrom(c, input.parent_handle, input.session);
        if (!found.ok)
            return refuse(c, found.status, found.reason);
        const disposition = input.disposition;
        if (typeof disposition !== "string" || !DISPOSITIONS.includes(disposition as Disposition))
            return refuse(c, 400, `disposition must be one of ${DISPOSITIONS.join(", ")}.`);
        const key = {
            parentHandle: found.caller.handle,
            childHandle: input.child_handle, parentRequestId: input.parent_request_id,
            resultMessageId: input.result_message_id, resultHash: input.result_hash,
        };
        if (typeof key.childHandle !== "string" || !HANDLE.test(key.childHandle)
            || !Number.isSafeInteger(key.parentRequestId) || !Number.isSafeInteger(key.resultMessageId)
            || typeof key.resultHash !== "string" || !key.resultHash)
            return refuse(c, 400, "Send the whole obligation key you read: child_handle, parent_request_id, result_message_id and result_hash.");
        if (!Number.isSafeInteger(input.expect_revision))
            return refuse(c, 400, "Send expect_revision, the revision you read.");
        try {
            const obligation = disposeObligation(db, authority(), {
                key: key as ObligationKey,
                expectRevision: input.expect_revision as number,
                disposition: disposition as Disposition,
                ...(input.acknowledge_stale_source === true ? { acknowledgeStaleSource: true } : {}),
            }, { guard: () => sameCaller(c, found.caller, found.caller.handle, input.session) });
            return c.json({ ok: true, obligation: snake(obligation), qualified_on: found.caller.binding.verified,
                attested_by_registry: found.caller.binding.attested });
        }
        catch (e) {
            return failed(c, e);
        }
    });
    app.get(`${BASE}/nudges`, (c) => {
        const m = machineOf(c);
        if (!m.ok)
            return m.response;
        const bound = (db.prepare("SELECT handle, machine, harness, session_uuid FROM ledger_agents WHERE machine=?")
            .all(m.machine) as {
            handle: string;
            machine: string | null;
            harness: string | null;
            session_uuid: string | null;
        }[])
            .filter((r) => r.machine && r.harness && r.session_uuid)
            .map((r) => ({ handle: r.handle, machine: r.machine!, harness: r.harness!,
            sessionUuid: r.session_uuid!, launchId: null, incarnation: null,
            verified: ["machine"] as const satisfies readonly string[],
            attested: ["harness", "sessionUuid"] as const satisfies readonly string[] }));
        const page = dueNudges(db, {
            now: now(), boundParents: bound as unknown as (NativeBindingSnapshot & {
                handle: string;
            })[],
            ...(options.nudgeMinimumAgeMs === undefined ? {} : { minimumAgeMs: options.nudgeMinimumAgeMs }),
            ...paging(c),
        });
        return c.json({
            rows: page.rows.map((t) => ({
                id: t.id, parent_handle: t.parentHandle, child_handle: t.childHandle,
                parent_request_id: t.parentRequestId, result_message_id: t.resultMessageId,
                result_hash: t.resultHash,
                matched_parent_binding: t.parent,
                unproven_binding: unprovenBindingFields(t.parent),
            })),
            next_after: page.nextAfter,
            delivers: false,
            note: "Reporting only: reading this sends no nudge and queues nothing.",
        });
    });
}
