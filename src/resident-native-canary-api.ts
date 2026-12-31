import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject } from "./native-runtime-acceptance.js";
import { configureResidentNativeQueueCanary, readResidentNativeQueueCanary, nativeQueueCanaryScopeKey, type NativeQueueCanaryScope } from "./resident-native-canary.js";
import { resolveResidentNativeTarget } from "./resident-native-target.js";
import { createResidentNativeQueueClient } from "./resident-native-client.js";
import { pendingWake } from "./resident-wake.js";
export interface ResidentNativeQueueInspection {
    subject: NativeAcceptanceSubject;
    scope: NativeQueueCanaryScope;
    verify: () => boolean;
    close: () => void;
}
export function mountResidentNativeCanary(app: Hono, db: DB, options: {
    machine: string;
    operator: (c: any) => boolean;
    profile: () => ResidentProfile;
    inspect?: () => Promise<ResidentNativeQueueInspection>;
}): void {
    const base = "/api/v1/ledger/resident/runtime/native-queue";
    const guard = async (c: any, next: () => Promise<void>) => {
        if (!options.operator(c))
            return c.json({ error: "Hub operator access required." }, 403);
        c.header("Cache-Control", "no-store");
        await next();
    };
    const inspect = options.inspect ?? (async () => {
        const target = resolveResidentNativeTarget(db, { machine: options.machine, profile: options.profile });
        const connection = await createResidentNativeQueueClient({ machine: target.machine, threadId: target.sessionUuid, ownerPid: target.nativePid, transcriptFile: target.file });
        try {
            const read = await connection.client.list(target.sessionUuid);
            if (!read.complete || !target.verify() || !connection.verify())
                throw Error("Readiness changed");
            return { subject: connection.subject, scope: target.scope, verify: () => target.verify() && connection.verify(), close: () => connection.close() };
        }
        catch (error) {
            connection.close();
            throw error;
        }
    });
    const status = () => {
        const current = readResidentNativeQueueCanary(db);
        let pending: unknown = null;
        try {
            const intent = pendingWake(db);
            if (intent?.transport === "native-queue")
                pending = { state: intent.queue!.state, held_reason: intent.queue!.heldReason ?? null, client_id: intent.queue!.clientId, native_queue_id: intent.queue!.nativeQueueId ?? null };
        }
        catch {
            pending = { state: "unverified", held_reason: "invalid-input-state" };
        }
        return { canary: current.config, config_state: current.reason, pending,
            pause_semantics: "Prevents new dispatcher handoffs; already accepted or running work may continue.",
            native_delete_semantics: "Pending row deletion is best effort and is not an atomic execution cancellation." };
    };
    app.get(base, guard, async (c) => {
        let inspected: ResidentNativeQueueInspection | undefined;
        try {
            inspected = await inspect();
            if (!inspected.verify())
                throw Error();
            return c.json({ ...status(), readiness: { available: true, subject: inspected.subject, subject_key: acceptanceSubjectKey(inspected.subject), scope: inspected.scope, scope_key: nativeQueueCanaryScopeKey(inspected.scope),
                    acceptance: lookupNativeAcceptance(db, inspected.subject) } });
        }
        catch {
            return c.json({ ...status(), readiness: { available: false, reason: "native-identity-or-queue-readiness-unverified" } });
        }
        finally {
            inspected?.close();
        }
    });
    app.patch(base, guard, bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "Canary settings are too large." }, 413) }), async (c) => {
        const body = await c.req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean" ||
            Object.keys(body).some(k => !["enabled", "session_uuid", "subject_key", "scope_key", "draft_classes"].includes(k)))
            return c.json({ error: "Use the explicit canary scope and switch." }, 400);
        if (body.enabled === false) {
            if (Object.keys(body).some(k => k !== "enabled"))
                return c.json({ error: "Disabling retains the current scope; supply only enabled:false." }, 400);
            try {
                configureResidentNativeQueueCanary(db, { enabled: false, machine: options.machine, sessionUuid: options.profile().session_uuid ?? "", profile: options.profile });
                return c.json(status());
            }
            catch {
                return c.json({ error: "Canary settings need inspection; no native input was changed." }, 409);
            }
        }
        if (typeof body.session_uuid !== "string" || typeof body.subject_key !== "string" || !/^[a-f0-9]{64}$/.test(body.subject_key) || typeof body.scope_key !== "string" || !/^[a-f0-9]{64}$/.test(body.scope_key) ||
            (body.draft_classes !== undefined && (!Array.isArray(body.draft_classes) || body.draft_classes.some((v: unknown) => typeof v !== "string"))))
            return c.json({ error: "Supply the bound session and observed runtime key." }, 400);
        let inspected: ResidentNativeQueueInspection | undefined;
        try {
            inspected = await inspect();
            if (!inspected.verify() || body.subject_key !== acceptanceSubjectKey(inspected.subject) || body.scope_key !== nativeQueueCanaryScopeKey(inspected.scope))
                throw Error();
            configureResidentNativeQueueCanary(db, { enabled: true, machine: options.machine, sessionUuid: body.session_uuid,
                subject: inspected.subject, scope: inspected.scope, draftClasses: body.draft_classes, profile: options.profile });
            return c.json(status());
        }
        catch {
            return c.json({ error: "Exact native readiness/acceptance is incomplete or the bound scope changed. Current delivery is unchanged." }, 409);
        }
        finally {
            inspected?.close();
        }
    });
}
