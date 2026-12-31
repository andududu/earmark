import type { DB } from "./db.js";
import { HARNESSES, KNOWN_REQUIREMENTS, compareVersions, harnessLabel, parseVersion, requiredVersion, versionRefusal, type HarnessFact, type Requirement } from "./harness-versions.js";
const MODEL = /^[A-Za-z0-9._/:-]{1,100}(?:\[[A-Za-z0-9]{1,8}\])?$/;
const FRESH_DAYS = 7;
export const LEARNED_DAYS = 3;
const learnedSince = (now: number) => new Date(now - LEARNED_DAYS * 86400000).toISOString();
export function initHarnessFleet(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS device_harnesses (
    machine TEXT NOT NULL, harness TEXT NOT NULL, version TEXT, path TEXT, install TEXT, observed_at TEXT NOT NULL,
    PRIMARY KEY (machine, harness));
  CREATE TABLE IF NOT EXISTS harness_requirements (
    harness TEXT NOT NULL, model TEXT NOT NULL, min_version TEXT NOT NULL, source TEXT NOT NULL, learned_at TEXT NOT NULL,
    PRIMARY KEY (harness, model));`);
}
export function recordDeviceHarnesses(db: DB, machine: string, reported: unknown, now = new Date().toISOString()): void {
    if (!reported || typeof reported !== "object" || Array.isArray(reported))
        return;
    for (const harness of HARNESSES) {
        const f = (reported as Record<string, Partial<HarnessFact> | undefined>)[harness];
        if (!f || typeof f !== "object")
            continue;
        const version = typeof f.version === "string" ? parseVersion(f.version) : null;
        const path = typeof f.path === "string" && f.path.startsWith("/") && f.path.length <= 300 && !/[\x00-\x1f]/.test(f.path) ? f.path : null;
        const install = ["native", "brew", "brew-formula", "npm", "unknown"].includes(f.install as string) ? f.install as string : "unknown";
        db.prepare(`INSERT INTO device_harnesses(machine,harness,version,path,install,observed_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(machine,harness) DO UPDATE SET version=excluded.version,path=excluded.path,install=excluded.install,observed_at=excluded.observed_at`)
            .run(machine.toLowerCase(), harness, version, path, install, now);
    }
}
export type DeviceHarness = {
    harness: string;
    version: string | null;
    path: string | null;
    install: string;
    observed_at: string;
};
export function deviceHarnesses(db: DB, machine: string): DeviceHarness[] {
    return db.prepare("SELECT harness,version,path,install,observed_at FROM device_harnesses WHERE machine=? ORDER BY harness")
        .all(machine.toLowerCase()) as DeviceHarness[];
}
export function learnedRequirements(db: DB, now = Date.now()): Requirement[] {
    return db.prepare("SELECT harness,model,min_version,source FROM harness_requirements WHERE learned_at>=?").all(learnedSince(now)) as Requirement[];
}
export function requirementsView(db: DB, now = Date.now()) {
    const learned = db.prepare("SELECT harness,model,min_version,source,learned_at FROM harness_requirements WHERE learned_at>=? ORDER BY harness,model")
        .all(learnedSince(now)) as (Requirement & {
        learned_at: string;
    })[];
    return [...KNOWN_REQUIREMENTS.map(r => ({ ...r, learned: false, expires_at: null })),
        ...learned.map(r => ({ ...r, learned: true, expires_at: new Date(Date.parse(r.learned_at) + LEARNED_DAYS * 86400000).toISOString() }))];
}
export function forgetRequirement(db: DB, harness: string, model: string): boolean {
    return db.prepare("DELETE FROM harness_requirements WHERE harness=? AND model=?").run(harness, model.replace(/\[[^\]]*\]$/, "").toLowerCase()).changes > 0;
}
export function learnRequirement(db: DB, launch: {
    id: number;
    machine: string;
    harness: string;
    model: string | null;
}, reported: unknown, now = Date.now()): void {
    const r = reported as {
        harness?: unknown;
        model?: unknown;
        min_version?: unknown;
    } | null;
    if (!r || r.harness !== launch.harness || !launch.model || r.model !== launch.model || !MODEL.test(launch.model))
        return;
    const min = typeof r.min_version === "string" ? parseVersion(r.min_version) : null;
    if (!min || !(HARNESSES as readonly string[]).includes(launch.harness))
        return;
    const fact = db.prepare("SELECT version FROM device_harnesses WHERE machine=? AND harness=?").get(launch.machine.toLowerCase(), launch.harness) as {
        version: string | null;
    } | undefined;
    if (!fact?.version || compareVersions(min, fact.version) <= 0 || min.split(".")[0] !== fact.version.split(".")[0])
        return;
    const model = launch.model.replace(/\[[^\]]*\]$/, "").toLowerCase();
    const builtIn = requiredVersion(launch.harness, model);
    if (builtIn && compareVersions(builtIn.min_version, min) >= 0)
        return;
    const current = learnedRequirements(db, now).find(x => x.harness === launch.harness && x.model === model);
    const kept = current && compareVersions(current.min_version, min) > 0 ? current.min_version : min;
    db.prepare(`INSERT INTO harness_requirements(harness,model,min_version,source,learned_at) VALUES (?,?,?,?,?)
    ON CONFLICT(harness,model) DO UPDATE SET min_version=excluded.min_version,source=excluded.source,learned_at=excluded.learned_at`)
        .run(launch.harness, model, kept, `launch #${launch.id} on ${launch.machine}: ${harnessLabel(launch.harness)} ${fact.version} refused ${launch.model}`, new Date(now).toISOString());
}
export type HarnessRefusal = {
    error: string;
    reason: "harness_too_old";
    machine: string;
    harness: string;
    model: string;
    installed: string;
    min_version: string;
    harness_update: {
        method: "POST";
        path: string;
        body: {
            kind: "harness-update";
            harness: string;
        };
    };
};
export function harnessRefusal(db: DB, machine: string, harness: string, model: string | null, now = Date.now()): HarnessRefusal | null {
    if (!model)
        return null;
    const required = requiredVersion(harness, model, learnedRequirements(db, now));
    if (!required)
        return null;
    const fact = db.prepare("SELECT version,observed_at FROM device_harnesses WHERE machine=? AND harness=?").get(machine.toLowerCase(), harness) as {
        version: string | null;
        observed_at: string;
    } | undefined;
    if (!fact?.version || now - Date.parse(fact.observed_at) > FRESH_DAYS * 86400000)
        return null;
    if (compareVersions(fact.version, required.min_version) >= 0)
        return null;
    return { error: versionRefusal(machine, harness, model, fact.version, required.min_version), reason: "harness_too_old", machine, harness, model,
        installed: fact.version, min_version: required.min_version,
        harness_update: { method: "POST", path: `/api/v1/ledger/devices/${machine}/tasks`, body: { kind: "harness-update", harness } } };
}
