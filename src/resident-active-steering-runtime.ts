import type { DB } from "./db.js";
import type { ResidentStore } from "./resident-store.js";
import type { TmuxRuntime } from "./tmux-runtime.js";
import type { NativeAcceptanceSubject } from "./native-runtime-acceptance.js";
import { lookupNativeAcceptance, acceptanceSubjectKey } from "./native-runtime-acceptance.js";
import { createResidentActiveSteerClient } from "./resident-native-client.js";
import { resolveResidentNativeTarget, type ResidentNativeTargetOptions } from "./resident-native-target.js";
import { ACTIVE_STEER_CONTRACT, ensureActiveSteerSchema, pendingActiveSteer, activeSteerForRequest, settleActiveSteerReceipt, submitActiveSteer, reconcileActiveSteer, type ActiveSteerTransport } from "./resident-active-steering.js";
export interface ActiveSteeringDependencies {
    enabled?: boolean;
    subject?: NativeAcceptanceSubject;
    createClient?: typeof createResidentActiveSteerClient;
    resolveTarget?: typeof resolveResidentNativeTarget;
}
export async function runActiveSteeringPass(db: DB, store: ResidentStore, options: ResidentNativeTargetOptions & {
    runtime: TmuxRuntime;
    activeSteering?: ActiveSteeringDependencies;
    now?: () => number;
}, input?: {
    requestId: number;
    revision: string;
}) {
    const clock = options.now ?? Date.now, p = store.getProfile(), config = options.activeSteering;
    let pending;
    try {
        pending = pendingActiveSteer(db, p);
        if (!pending && input && activeSteerForRequest(db, input.requestId, input.revision)?.state === 'rejected')
            return { handled: false, gate: 'native_steer_rejected' };
    }
    catch {
        return { handled: true, gate: "native_steer_held", active: false };
    }
    if (pending) {
        const observed = settleActiveSteerReceipt({ db, store }, pending.id, clock());
        if (observed?.state === 'observed')
            pending = null;
    }
    if (!pending && (!input || config?.enabled !== true))
        return { handled: false, gate: "native_steer_off" };
    if (config?.enabled !== true || !config.subject || config.subject.harness !== 'codex' || config.subject.operation !== 'active-steer' ||
        !Object.entries(ACTIVE_STEER_CONTRACT).every(([k, v]) => (config.subject!.adapter as any)?.[k] === v) || lookupNativeAcceptance(db, config.subject).outcome !== 'passed')
        return { handled: !!pending, gate: pending ? "native_steer_held" : "native_steer_unqualified", active: false };
    let connection: Awaited<ReturnType<typeof createResidentActiveSteerClient>> | undefined;
    try {
        const target = (config.resolveTarget ?? resolveResidentNativeTarget)(db, options);
        connection = await (config.createClient ?? createResidentActiveSteerClient)({ enabled: true, machine: options.machine,
            threadId: target.sessionUuid, launchId: target.scope.launchId, ownerPid: target.nativePid, transcriptFile: target.file, expectedSubject: config.subject });
        if (acceptanceSubjectKey(connection.subject) !== acceptanceSubjectKey(config.subject))
            return { handled: true, gate: 'native_steer_changed', active: false };
        const transport: ActiveSteerTransport = { ...connection.transport, snapshot: () => {
                const s = connection!.transport.snapshot();
                return { ...s, peerVerified: s.peerVerified && target.verify() && connection!.verify() && s.binding.machine === options.machine &&
                        s.binding.sessionUuid === target.sessionUuid && s.binding.launchId === target.scope.launchId && s.binding.nativePid === target.nativePid &&
                        s.binding.nativeStartedAt === target.scope.startedAt && s.binding.transcriptFile === target.file };
            } };
        const ctx = { db, store, transport, subject: connection.subject, clock };
        const turn = () => { const s = transport.snapshot(); return !s.peerVerified ? 'unknown' as const : s.activeTurnId ? 'active' as const : s.turnState === 'complete' ? 'complete' as const : 'unknown' as const; };
        if (pending) {
            const result = await reconcileActiveSteer(ctx, pending.id, clock());
            const observedTurn = turn();
            return { handled: result?.state !== 'observed', gate: 'native_steer_' + (result?.state ?? 'held'), active: observedTurn === 'active', turn: observedTurn };
        }
        if (!input)
            return { handled: false, gate: "native_steer_off" };
        const snapshot = transport.snapshot();
        if (!snapshot.peerVerified || !snapshot.activeTurnId)
            return { handled: true, gate: "native_steer_changed", active: false };
        ensureActiveSteerSchema(db);
        const result = await submitActiveSteer(ctx, { enabled: true, ...input, binding: snapshot.binding, expectedTurnId: snapshot.activeTurnId }, clock());
        const observedTurn = turn();
        return { handled: true, gate: "native_steer_" + result.status, active: observedTurn === 'active', turn: observedTurn };
    }
    catch {
        return { handled: true, gate: "native_steer_held", active: false };
    }
    finally {
        connection?.close();
    }
}
