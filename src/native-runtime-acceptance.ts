import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.js";
export const NATIVE_ACCEPTANCE_META_KEY = "native_runtime_acceptance:v1";
export const NATIVE_ACCEPTANCE_LIMIT = 200;
const MAX_RECORD_BYTES = 24000;
const MAX_STORAGE_BYTES = NATIVE_ACCEPTANCE_LIMIT * (MAX_RECORD_BYTES + 128) + 128;
function allowedFixture(_id: string): boolean { return false; }
export type NativeOperation = "idle-wake" | "active-steer" | "idle-queue" | "hook-delivery";
export type NativeCaseResult = "pass" | "fail" | "not-tested";
export type NativeCase = "delivery" | "identity" | "draft" | "usage" | NativeOperation | "lost-result" | "restart" | "concurrent-claim" | "stop-drain" | "completion-race";
export type NativeExecutable = Readonly<{
    realpath: string;
    sha256: string;
    size: number;
}>;
export type ObservedNativeExecutable = Readonly<{
    kind: "observed-process";
    executable: NativeExecutable;
}>;
export type NativeExecutableRole = ObservedNativeExecutable | Readonly<{
    kind: "inapplicable";
}>;
export interface NativeAcceptanceSubject {
    machine: string;
    platform: "darwin" | "linux" | "win32" | "freebsd" | "openbsd" | "aix" | "sunos";
    arch: "x64" | "arm64" | "arm" | "ia32" | "ppc64" | "s390x" | "riscv64";
    harness: "codex" | "claude-code";
    operation: NativeOperation;
    adapter: {
        contract: string;
        version: string;
        settingsSha256: string;
    };
    ownerExecutionMode: "tui" | "app-server" | "client-server";
    owner: ObservedNativeExecutable;
    client: NativeExecutableRole;
    server: NativeExecutableRole;
}
export interface NativeAcceptanceRecord {
    schemaVersion: 1;
    evidenceKind: "reported-private-fixture";
    subject: NativeAcceptanceSubject;
    observedAt: number;
    fixture: {
        private: true;
        fixtureUUID: string;
        machine: string;
        harness: "codex" | "claude-code";
    };
    artifact: {
        sha256: string;
        size: number;
    };
    cases: Partial<Record<NativeCase, NativeCaseResult>>;
}
export type NativeAcceptanceOutcome = "passed" | "partial" | "failed" | "unverified";
export interface NativeAcceptanceResult {
    outcome: NativeAcceptanceOutcome;
    reason: "reported-evidence" | "missing-evidence" | "invalid-subject" | "invalid-record" | "subject-mismatch" | "corrupt-storage" | "storage-unavailable";
    missingCases: readonly NativeCase[];
    record?: NativeAcceptanceRecord;
}
const BASE: readonly NativeCase[] = ["delivery", "identity", "draft", "usage"];
export const NATIVE_ACCEPTANCE_REQUIRED_CASES: Readonly<Record<NativeOperation, readonly NativeCase[]>> = Object.freeze({
    "idle-wake": Object.freeze([...BASE, "idle-wake"] as NativeCase[]),
    "active-steer": Object.freeze([...BASE, "active-steer"] as NativeCase[]),
    "idle-queue": Object.freeze([...BASE, "idle-queue", "lost-result", "restart", "concurrent-claim", "stop-drain"] as NativeCase[]),
    "hook-delivery": Object.freeze([...BASE, "hook-delivery", "restart"] as NativeCase[]),
});
export const NATIVE_RPC_STEER_REQUIRED_CASES: readonly NativeCase[] = Object.freeze([...BASE, "active-steer", "lost-result", "restart", "concurrent-claim", "completion-race"] as NativeCase[]);
const CASES = [...new Set([...Object.values(NATIVE_ACCEPTANCE_REQUIRED_CASES).flat(), ...NATIVE_RPC_STEER_REQUIRED_CASES])];
const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const slug = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && SHA256.test(v);
const size = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const timestamp = (v: unknown, now: number): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= now;
function object(v: unknown): v is Record<string, any> {
    if (!v || typeof v !== "object" || Array.isArray(v))
        return false;
    const proto = Object.getPrototypeOf(v);
    return (proto === Object.prototype || proto === null) && Reflect.ownKeys(v).every(k => {
        const d = Object.getOwnPropertyDescriptor(v, k)!;
        return typeof k === "string" && d.enumerable && "value" in d;
    });
}
function keys(v: unknown, expected: readonly string[]): v is Record<string, any> {
    return object(v) && Object.keys(v).length === expected.length && expected.every(k => Object.hasOwn(v, k));
}
function executable(v: unknown): v is NativeExecutable {
    return keys(v, ["realpath", "sha256", "size"]) && typeof v.realpath === "string" &&
        v.realpath.length <= 4096 && !/[\x00-\x1f\x7f]/.test(v.realpath) &&
        (path.posix.isAbsolute(v.realpath) || path.win32.isAbsolute(v.realpath)) && digest(v.sha256) && size(v.size);
}
function observed(v: unknown): v is ObservedNativeExecutable {
    return keys(v, ["kind", "executable"]) && v.kind === "observed-process" && executable(v.executable);
}
function validSubject(v: unknown): v is NativeAcceptanceSubject {
    if (!keys(v, ["machine", "platform", "arch", "harness", "operation", "adapter", "ownerExecutionMode", "owner", "client", "server"]))
        return false;
    if (!slug(v.machine) || !["darwin", "linux", "win32", "freebsd", "openbsd", "aix", "sunos"].includes(v.platform) ||
        !["x64", "arm64", "arm", "ia32", "ppc64", "s390x", "riscv64"].includes(v.arch) ||
        !["codex", "claude-code"].includes(v.harness) || typeof v.operation !== "string" || !Object.hasOwn(NATIVE_ACCEPTANCE_REQUIRED_CASES, v.operation) ||
        !keys(v.adapter, ["contract", "version", "settingsSha256"]) || !slug(v.adapter.contract) ||
        !slug(v.adapter.version) || !digest(v.adapter.settingsSha256) || !observed(v.owner))
        return false;
    const rpcSteer = v.adapter.contract === "resident-active-steer";
    if (rpcSteer && (v.harness !== "codex" || v.operation !== "active-steer" || v.adapter.version !== "1"))
        return false;
    const tuiRpcSteer = rpcSteer && v.harness === "codex" && v.operation === "active-steer" && v.adapter.version === "1";
    if (v.ownerExecutionMode === "tui")
        return v.operation === "idle-queue" || tuiRpcSteer
            ? observed(v.client) && observed(v.server)
            : [v.client, v.server].every(r => keys(r, ["kind"]) && r.kind === "inapplicable");
    return ["app-server", "client-server"].includes(v.ownerExecutionMode) && observed(v.client) && observed(v.server);
}
function canonical(v: any): string {
    if (Array.isArray(v))
        return `[${v.map(canonical).join(",")}]`;
    if (v && typeof v === "object")
        return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
    return JSON.stringify(v);
}
function freeze<T>(v: T): T {
    if (v && typeof v === "object") {
        for (const child of Object.values(v))
            freeze(child);
        Object.freeze(v);
    }
    return v;
}
function unverified(reason: NativeAcceptanceResult["reason"]): NativeAcceptanceResult {
    return freeze({ outcome: "unverified", reason, missingCases: [] });
}
export function inspectNativeExecutable(file: string): NativeExecutable {
    let fd: number | undefined;
    try {
        const realpath = fs.realpathSync(file);
        const before = fs.statSync(realpath, { bigint: true });
        fd = fs.openSync(realpath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
            a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode;
        if (!same(before, fs.fstatSync(fd, { bigint: true })) || before.size <= 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER))
            throw new Error();
        const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
        let bytes = 0;
        while (bytes < Number(before.size)) {
            const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - bytes), bytes);
            if (!n)
                throw new Error();
            hash.update(buffer.subarray(0, n));
            bytes += n;
        }
        if (fs.readSync(fd, buffer, 0, 1, bytes) !== 0 || !same(before, fs.fstatSync(fd, { bigint: true })) ||
            fs.realpathSync(file) !== realpath || !same(before, fs.statSync(realpath, { bigint: true })))
            throw new Error();
        const identity = { realpath, sha256: hash.digest("hex"), size: bytes };
        if (!executable(identity))
            throw new Error();
        return freeze(identity);
    }
    catch {
        throw new Error("Native executable inspection failed or file changed");
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export function inspectNativeExecutableArchitecture(file: string): NativeAcceptanceSubject["arch"] {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK), header = Buffer.alloc(32);
    try {
        if (!fs.fstatSync(fd).isFile())
            throw new Error("Native executable must be regular");
        const length = fs.readSync(fd, header, 0, header.length, 0);
        let architecture: NativeAcceptanceSubject["arch"] | undefined;
        if (length >= 8) {
            const little = header.readUInt32LE(0), big = header.readUInt32BE(0);
            if ([0xfeedface, 0xfeedfacf].includes(little) || [0xfeedface, 0xfeedfacf].includes(big)) {
                const cpu = [0xfeedface, 0xfeedfacf].includes(little) ? header.readUInt32LE(4) : header.readUInt32BE(4);
                const types: Record<number, NativeAcceptanceSubject["arch"]> = { 7: "ia32", 12: "arm", 16777223: "x64", 16777228: "arm64" };
                architecture = types[cpu];
                if ([little, big].includes(0xfeedfacf) !== ["x64", "arm64"].includes(architecture))
                    architecture = undefined;
            }
            else if (length >= 20 && header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && [1, 2].includes(header[5])) {
                const cpu = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
                const types: Record<number, NativeAcceptanceSubject["arch"]> = header[4] === 1 ? { 3: "ia32", 40: "arm" } : header[4] === 2 ? { 62: "x64", 183: "arm64", 21: "ppc64", 22: "s390x", 243: "riscv64" } : {};
                architecture = types[cpu];
            }
        }
        if (!architecture)
            throw new Error("Native executable architecture is unverified or universal");
        return architecture;
    }
    finally {
        fs.closeSync(fd);
    }
}
export function acceptanceSubjectKey(subject: NativeAcceptanceSubject): string {
    if (!validSubject(subject))
        throw new Error("Invalid native acceptance subject");
    return createHash("sha256").update(canonical(subject)).digest("hex");
}
export function validateNativeAcceptance(input: unknown, expected?: NativeAcceptanceSubject): NativeAcceptanceResult {
    if (expected !== undefined && !validSubject(expected))
        return unverified("invalid-subject");
    const v = input;
    if (!keys(v, ["schemaVersion", "evidenceKind", "subject", "observedAt", "fixture", "artifact", "cases"]) ||
        v.schemaVersion !== 1 || v.evidenceKind !== "reported-private-fixture" || !validSubject(v.subject) ||
        !timestamp(v.observedAt, Date.now()) ||
        !keys(v.fixture, ["private", "fixtureUUID", "machine", "harness"]) || v.fixture.private !== true ||
        typeof v.fixture.fixtureUUID !== "string" || !UUID.test(v.fixture.fixtureUUID) || !allowedFixture(v.fixture.fixtureUUID) ||
        v.fixture.machine !== v.subject.machine || v.fixture.harness !== v.subject.harness ||
        !keys(v.artifact, ["sha256", "size"]) || !digest(v.artifact.sha256) || !size(v.artifact.size) ||
        !object(v.cases) || Object.keys(v.cases).length > CASES.length ||
        !Object.entries(v.cases).every(([k, result]) => CASES.includes(k as NativeCase) && ["pass", "fail", "not-tested"].includes(result))) {
        return unverified("invalid-record");
    }
    const json = canonical(v);
    if (Buffer.byteLength(json) > MAX_RECORD_BYTES)
        return unverified("invalid-record");
    if (expected && canonical(v.subject) !== canonical(expected))
        return unverified("subject-mismatch");
    const record = JSON.parse(json) as NativeAcceptanceRecord;
    const required = record.subject.adapter.contract === 'resident-active-steer' ? NATIVE_RPC_STEER_REQUIRED_CASES : NATIVE_ACCEPTANCE_REQUIRED_CASES[record.subject.operation];
    const missingCases = required.filter(c => !record.cases[c] || record.cases[c] === "not-tested");
    const outcome = Object.values(record.cases).includes("fail") ? "failed" : missingCases.length ? "partial" : "passed";
    return freeze({ outcome, reason: "reported-evidence", missingCases, record });
}
interface Entry {
    key: string;
    storedAt: number;
    record: NativeAcceptanceRecord;
}
function readEntries(db: DB): Entry[] {
    const row = db.prepare("SELECT v FROM meta WHERE k=?").get(NATIVE_ACCEPTANCE_META_KEY) as {
        v: unknown;
    } | undefined;
    if (!row)
        return [];
    if (typeof row.v !== "string" || Buffer.byteLength(row.v) > MAX_STORAGE_BYTES)
        throw new Error("Corrupt native acceptance storage");
    let data: unknown;
    try {
        data = JSON.parse(row.v);
    }
    catch {
        throw new Error("Corrupt native acceptance storage");
    }
    if (!keys(data, ["schemaVersion", "entries"]) || data.schemaVersion !== 1 || !Array.isArray(data.entries) || data.entries.length > NATIVE_ACCEPTANCE_LIMIT)
        throw new Error("Corrupt native acceptance storage");
    const seen = new Set<string>(), now = Date.now();
    for (const e of data.entries) {
        if (!keys(e, ["key", "storedAt", "record"]) || !digest(e.key) || seen.has(e.key) || !timestamp(e.storedAt, now))
            throw new Error("Corrupt native acceptance storage");
        const checked = validateNativeAcceptance(e.record);
        if (!checked.record || e.record.observedAt > e.storedAt || acceptanceSubjectKey(checked.record.subject) !== e.key)
            throw new Error("Corrupt native acceptance storage");
        seen.add(e.key);
    }
    return data.entries as Entry[];
}
export function storeNativeAcceptance(db: DB, input: unknown): NativeAcceptanceResult {
    const checked = validateNativeAcceptance(input);
    if (!checked.record)
        throw new Error("Invalid native acceptance record");
    const record = checked.record, key = acceptanceSubjectKey(record.subject);
    db.transaction(() => {
        const entries = readEntries(db), previous = entries.find(e => e.key === key);
        if (previous && record.observedAt <= previous.record.observedAt) {
            if (canonical(previous.record) === canonical(record))
                return;
            throw new Error("Native acceptance evidence is stale or conflicts with existing evidence");
        }
        const storedAt = Date.now();
        if (record.observedAt > storedAt)
            throw new Error("Invalid native acceptance timestamp");
        const next = [...entries.filter(e => e.key !== key), { key, storedAt, record }].slice(-NATIVE_ACCEPTANCE_LIMIT);
        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .run(NATIVE_ACCEPTANCE_META_KEY, JSON.stringify({ schemaVersion: 1, entries: next }));
    }).immediate();
    return checked;
}
export function lookupNativeAcceptance(db: DB, subject: NativeAcceptanceSubject): NativeAcceptanceResult {
    if (!validSubject(subject))
        return unverified("invalid-subject");
    let entries: Entry[];
    try {
        entries = readEntries(db);
    }
    catch (error) {
        return unverified(error instanceof Error && error.message === "Corrupt native acceptance storage" ? "corrupt-storage" : "storage-unavailable");
    }
    const entry = entries.find(e => e.key === acceptanceSubjectKey(subject));
    return entry ? validateNativeAcceptance(entry.record, subject) : unverified("missing-evidence");
}
