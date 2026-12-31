import { randomUUID, createHash } from "node:crypto";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject } from "./native-runtime-acceptance.js";
import { pendingWake } from "./resident-wake.js";
export const NATIVE_QUEUE_CANARY_KEY = "resident_native_queue_canary:v1";
export const NATIVE_QUEUE_DRAFT_CLASSES = ["empty", "plain", "unicode"] as const;
export type NativeQueueDraftClass = typeof NATIVE_QUEUE_DRAFT_CLASSES[number];
export interface NativeQueueCanaryScope {
    launchId: number;
    paneId: string;
    panePid: number;
    nativePid: number;
    startedAt: number;
}
export interface ResidentNativeQueueCanary {
    schemaVersion: 1;
    enabled: boolean;
    machine: string;
    sessionUuid: string;
    subject: NativeAcceptanceSubject;
    subjectKey: string;
    draftClasses: NativeQueueDraftClass[];
    scope: NativeQueueCanaryScope;
    generation: string;
    updatedAt: number;
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const validScope = (v: unknown): v is NativeQueueCanaryScope => !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).sort().join(",") === ["launchId", "paneId", "panePid", "nativePid", "startedAt"].sort().join(",") &&
    ["launchId", "panePid", "nativePid", "startedAt"].every(k => Number.isSafeInteger((v as any)[k]) && (v as any)[k] > 0) &&
    (v as any).startedAt <= Date.now() && typeof (v as any).paneId === "string" && /^%\d+$/.test((v as any).paneId);
export const nativeQueueCanaryScopeMatches = (a: NativeQueueCanaryScope, b: NativeQueueCanaryScope): boolean => validScope(a) && validScope(b) &&
    (["launchId", "paneId", "panePid", "nativePid", "startedAt"] as const).every(k => a[k] === b[k]);
export function nativeQueueCanaryScopeKey(scope: NativeQueueCanaryScope): string {
    if (!validScope(scope))
        throw Error("Invalid native scope.");
    return createHash("sha256").update(JSON.stringify([scope.launchId, scope.paneId, scope.panePid, scope.nativePid, scope.startedAt])).digest("hex");
}
export function readResidentNativeQueueCanary(db: DB): {
    config: ResidentNativeQueueCanary | null;
    reason: "missing" | "valid" | "corrupt";
} {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(NATIVE_QUEUE_CANARY_KEY) as {
        v: string;
    } | undefined;
    if (!row)
        return { config: null, reason: "missing" };
    try {
        if (typeof row.v !== "string" || Buffer.byteLength(row.v) > 24000)
            throw Error();
        const c = JSON.parse(row.v);
        if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).sort().join(",") !== ["schemaVersion", "enabled", "machine", "sessionUuid", "subject", "subjectKey", "draftClasses", "scope", "generation", "updatedAt"].sort().join(",") ||
            c.schemaVersion !== 1 || typeof c.enabled !== "boolean" || !uuid(c.sessionUuid) || !uuid(c.generation) ||
            c.machine !== c.subject?.machine || c.subject?.harness !== "codex" || c.subject?.operation !== "idle-queue" ||
            c.subjectKey !== acceptanceSubjectKey(c.subject) || !Number.isSafeInteger(c.updatedAt) || c.updatedAt <= 0 || c.updatedAt > Date.now() ||
            !validScope(c.scope) || !Array.isArray(c.draftClasses) || !c.draftClasses.length || new Set(c.draftClasses).size !== c.draftClasses.length ||
            !c.draftClasses.every((v: unknown) => NATIVE_QUEUE_DRAFT_CLASSES.includes(v as NativeQueueDraftClass)))
            throw Error();
        return { config: c as ResidentNativeQueueCanary, reason: "valid" };
    }
    catch {
        return { config: null, reason: "corrupt" };
    }
}
export function configureResidentNativeQueueCanary(db: DB, options: {
    enabled: boolean;
    machine: string;
    sessionUuid: string;
    subject?: NativeAcceptanceSubject;
    draftClasses?: NativeQueueDraftClass[];
    profile: () => ResidentProfile;
    scope?: NativeQueueCanaryScope;
}): ResidentNativeQueueCanary | null {
    return db.transaction(() => {
        const p = options.profile(), previous = readResidentNativeQueueCanary(db);
        if (p.machine !== options.machine)
            throw Error("Use this hub's resident machine.");
        if (!options.enabled) {
            if (!previous.config)
                return null;
            const off = { ...previous.config, enabled: false, generation: randomUUID(), updatedAt: Date.now() };
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(off), NATIVE_QUEUE_CANARY_KEY);
            return off;
        }
        if (p.harness !== "codex" || !p.session_uuid || p.session_uuid !== options.sessionUuid || !uuid(p.session_uuid) || p.launch_id == null || p.launch_bind_nonce_hash)
            throw Error("The bound Codex resident changed or is not ready.");
        if (!validScope(options.scope) || options.scope.launchId !== p.launch_id)
            throw Error("The native owner scope changed or is unverified.");
        if (pendingWake(db))
            throw Error("Resolve pending native input before enabling the canary.");
        if (!p.enabled || p.runtime_wake_uncertain || p.last_error)
            throw Error("The resident must be enabled and free of unresolved input.");
        const subject = structuredClone(options.subject), classes = options.draftClasses ?? [...NATIVE_QUEUE_DRAFT_CLASSES];
        if (!subject || subject.machine !== p.machine || subject.harness !== p.harness || subject.operation !== "idle-queue" ||
            subject.adapter.contract !== "resident-native-queue" || subject.adapter.version !== "2" || lookupNativeAcceptance(db, subject).outcome !== "passed")
            throw Error("Exact runtime acceptance for this queue contract is incomplete.");
        if (!classes.length || new Set(classes).size !== classes.length || !classes.every(c => NATIVE_QUEUE_DRAFT_CLASSES.includes(c)))
            throw Error("Unsupported draft class.");
        const config: ResidentNativeQueueCanary = { schemaVersion: 1, enabled: true, machine: p.machine, sessionUuid: p.session_uuid,
            subject, subjectKey: acceptanceSubjectKey(subject), draftClasses: [...classes], scope: structuredClone(options.scope), generation: randomUUID(), updatedAt: Date.now() };
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(NATIVE_QUEUE_CANARY_KEY, JSON.stringify(config));
        return config;
    }).immediate();
}
export function nativeQueueCanaryMatches(config: ResidentNativeQueueCanary | null, p: ResidentProfile, subject: NativeAcceptanceSubject, scope: NativeQueueCanaryScope): boolean {
    try {
        return !!config?.enabled && config.machine === p.machine && config.sessionUuid === p.session_uuid && p.harness === "codex" &&
            config.subjectKey === acceptanceSubjectKey(subject) && nativeQueueCanaryScopeMatches(config.scope, scope);
    }
    catch {
        return false;
    }
}
