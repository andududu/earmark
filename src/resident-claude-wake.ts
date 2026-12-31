import type { Hono } from "hono";
import { readRepinLog } from "./resident-claude-repin.js";
import { bodyLimit } from "hono/body-limit";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { acceptanceSubjectKey, inspectNativeExecutable, lookupNativeAcceptance, type NativeAcceptanceSubject, type NativeExecutable } from "./native-runtime-acceptance.js";
import { pendingWake } from "./resident-wake.js";
import { openHandover } from "./resident-handover.js";
export const CLAUDE_WAKE_KEY = "resident_claude_wake:v1";
export const CLAUDE_WAKE_CONTRACT = Object.freeze({ contract: "resident-claude-wake", version: "2" });
export interface ResidentClaudeWake {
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
export function readResidentClaudeWake(db: DB): ResidentClaudeWake | null {
    const raw = (db.prepare("SELECT v FROM meta WHERE k=?").get(CLAUDE_WAKE_KEY) as {
        v: string;
    } | undefined)?.v;
    return raw ? JSON.parse(raw) : null;
}
function contractSubject(s: NativeAcceptanceSubject | undefined, machine: string): boolean {
    return Boolean(s && s.machine === machine && s.harness === "claude-code" && s.operation === "idle-wake" &&
        s.adapter.contract === CLAUDE_WAKE_CONTRACT.contract && s.adapter.version === CLAUDE_WAKE_CONTRACT.version);
}
let observedImage: {
    key: string;
    executable: NativeExecutable;
} | null = null;
export function runningNativeExecutable(pid: number, proc = "/proc"): NativeExecutable | null {
    try {
        if (!Number.isSafeInteger(pid) || pid < 1)
            return null;
        const link = fs.readlinkSync(path.join(proc, String(pid), "exe"));
        if (!path.isAbsolute(link) || link.endsWith(" (deleted)"))
            return null;
        const mapped = fs.statSync(path.join(proc, String(pid), "exe"), { bigint: true });
        const key = [mapped.dev, mapped.ino, mapped.size, mapped.mtimeNs, mapped.ctimeNs].join(":");
        if (observedImage?.key !== key)
            observedImage = { key, executable: inspectNativeExecutable(link) };
        const file = fs.statSync(observedImage.executable.realpath, { bigint: true });
        return file.dev === mapped.dev && file.ino === mapped.ino ? observedImage.executable : null;
    }
    catch {
        return null;
    }
}
export function residentClaudeWakeAllowed(db: DB, p: ResidentProfile, running?: () => NativeExecutable | null): boolean {
    try {
        const c = readResidentClaudeWake(db);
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
export function configureResidentClaudeWake(db: DB, options: {
    machine: string;
    profile: () => ResidentProfile;
    enabled: boolean;
    sessionUuid?: string;
    launchId?: number;
    subject?: NativeAcceptanceSubject;
}): ResidentClaudeWake | null {
    return db.transaction(() => {
        const previous = readResidentClaudeWake(db), p = options.profile();
        if (!options.enabled) {
            if (!previous)
                return null;
            const off = { ...previous, enabled: false, generation: randomUUID(), updatedAt: Date.now() };
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(off), CLAUDE_WAKE_KEY);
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
            throw Error("Exact runtime acceptance for the Claude wake contract is incomplete.");
        const config: ResidentClaudeWake = { schemaVersion: 1, enabled: true, machine: p.machine, sessionUuid: options.sessionUuid!,
            launchId: options.launchId!, subject: subject!, subjectKey: acceptanceSubjectKey(subject!), generation: randomUUID(), updatedAt: Date.now() };
        db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(CLAUDE_WAKE_KEY, JSON.stringify(config));
        return config;
    }).immediate();
}
export function mountResidentClaudeWake(app: Hono, db: DB, options: {
    machine: string;
    operator: (c: any) => boolean;
    profile: () => ResidentProfile;
}): void {
    const base = "/api/v1/ledger/resident/runtime/claude-wake";
    const guard = async (c: any, next: () => Promise<void>) => {
        if (!options.operator(c) || c.req.header("x-earmark-resident-session"))
            return c.json({ error: "Hub operator access required." }, 403);
        c.header("Cache-Control", "no-store");
        await next();
    };
    const status = () => {
        let config: ResidentClaudeWake | null = null, state = "ok";
        try {
            config = readResidentClaudeWake(db);
        }
        catch {
            state = "corrupt";
        }
        return { config, config_state: state, allowed_now: residentClaudeWakeAllowed(db, options.profile()), repins: readRepinLog(db),
            semantics: "Guarded terminal wake only: idle composer, exact prompt, one Enter. No re-Enter, draft clearing, steering or revival. " +
                "allowed_now covers the configuration; each wake also requires the resident's running executable to be the accepted one." };
    };
    app.get(base, guard, c => c.json(status()));
    app.patch(base, guard, bodyLimit({ maxSize: 8192, onError: c => c.json({ error: "Settings are too large." }, 413) }), async (c) => {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.enabled !== "boolean" ||
            Object.keys(b).some(k => !["enabled", "session_uuid", "launch_id", "subject"].includes(k)) ||
            (b.enabled === false && Object.keys(b).length !== 1))
            return c.json({ error: "Supply enabled:false alone, or enabled:true with session_uuid, launch_id and the accepted subject." }, 400);
        try {
            configureResidentClaudeWake(db, { machine: options.machine, profile: options.profile, enabled: b.enabled,
                sessionUuid: b.session_uuid, launchId: b.launch_id, subject: b.subject });
            return c.json(status());
        }
        catch (e) {
            return c.json({ error: e instanceof Error ? e.message : "Settings need inspection." }, 409);
        }
    });
}
