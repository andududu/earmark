import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { VAULT_KEY_BYTES } from "./vault-crypto.js";
export type VaultKeyProviderState = "missing" | "locked" | "denied" | "unavailable";
export type VaultKeyState = "ready" | VaultKeyProviderState | "mismatched";
export type VaultKeychainClass = "data-protection" | "file";
export class VaultKeyError extends Error {
    constructor(readonly state: VaultKeyProviderState, message: string) {
        super(message);
        this.name = "VaultKeyError";
    }
}
export interface VaultKeyMaterial {
    version: number;
    key: Buffer;
    keychain: VaultKeychainClass | null;
}
export interface VaultKeyProvider {
    readonly id: string;
    readonly locator: string;
    readonly version: number;
    load(): Promise<VaultKeyMaterial>;
    create(): Promise<VaultKeyMaterial>;
}
export const VAULT_HELPER_EXIT = { ok: 0, missing: 44, locked: 45, denied: 46, unavailable: 47, exists: 48 } as const;
export const VAULT_KEY_SERVICE = "dev.earmark.vault";
export const DEFAULT_VAULT_HELPER = path.join(os.homedir(), ".earmark", "EarmarkVaultKey");
const KEY_B64 = Math.ceil(VAULT_KEY_BYTES / 3) * 4;
const MAX_HELPER_OUTPUT = 256;
const CLASSES: VaultKeychainClass[] = ["data-protection", "file"];
export interface HelperResult {
    code: number;
    stdout: Buffer;
}
export type HelperRun = (operation: "load" | "create", argv: string[], stdin: Buffer | null) => Promise<HelperResult>;
export interface MacKeychainOptions {
    service?: string;
    version?: number;
    helper?: string;
    timeoutMs?: number;
    platform?: string;
    run?: HelperRun;
}
function helperOrNull(helper: string): string | null {
    try {
        const stat = fs.lstatSync(helper);
        if (!stat.isFile())
            return null;
        if (typeof process.getuid === "function" && stat.uid !== process.getuid())
            return null;
        if (stat.mode & 0o022)
            return null;
        const dir = fs.lstatSync(path.dirname(helper));
        if (!dir.isDirectory() || dir.mode & 0o022)
            return null;
        return helper;
    }
    catch {
        return null;
    }
}
function spawnHelper(helper: string, timeoutMs: number): HelperRun {
    return (_operation, argv, stdin) => new Promise<HelperResult>((resolve, reject) => {
        const child = spawn(helper, argv, { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        let size = 0, settled = false;
        const finish = (fn: () => void) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            fn();
        };
        const timer = setTimeout(() => finish(() => {
            child.kill("SIGKILL");
            reject(new VaultKeyError("unavailable", "the vault key helper did not answer in time"));
        }), timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_HELPER_OUTPUT)
                return finish(() => {
                    child.kill("SIGKILL");
                    reject(new VaultKeyError("unavailable", "the vault key helper returned more output than a key"));
                });
            chunks.push(chunk);
        });
        child.on("error", () => finish(() => reject(new VaultKeyError("unavailable", "the vault key helper could not be started"))));
        child.on("close", (code) => finish(() => resolve({ code: code ?? VAULT_HELPER_EXIT.unavailable, stdout: Buffer.concat(chunks) })));
        if (stdin)
            child.stdin.end(stdin);
        else
            child.stdin.end();
    });
}
function failure(code: number): VaultKeyError {
    switch (code) {
        case VAULT_HELPER_EXIT.missing: return new VaultKeyError("missing", "no vault key exists in this host's keychain");
        case VAULT_HELPER_EXIT.locked: return new VaultKeyError("locked", "the keychain is locked, so the vault key cannot be read");
        case VAULT_HELPER_EXIT.denied: return new VaultKeyError("denied", "the keychain refused access to the vault key");
        default: return new VaultKeyError("unavailable", "the vault key helper failed");
    }
}
function parseHelperOutput(stdout: Buffer, expectKey: boolean): {
    keychain: VaultKeychainClass;
    key: Buffer | null;
} {
    const text = stdout.toString("utf8");
    if (/[^\x20-\x7e\n]/.test(text))
        throw new VaultKeyError("unavailable", "the vault key helper returned unreadable output");
    const lines = text.split("\n").filter((line) => line.length);
    const keychain = lines[0] as VaultKeychainClass;
    if (!CLASSES.includes(keychain))
        throw new VaultKeyError("unavailable", "the vault key helper did not name a keychain");
    if (!expectKey) {
        if (lines.length !== 1)
            throw new VaultKeyError("unavailable", "the vault key helper returned unexpected output");
        return { keychain, key: null };
    }
    if (lines.length !== 2 || lines[1].length !== KEY_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(lines[1]))
        throw new VaultKeyError("unavailable", "the vault key helper did not return a key");
    const key = Buffer.from(lines[1], "base64");
    if (key.length !== VAULT_KEY_BYTES)
        throw new VaultKeyError("unavailable", "the vault key helper returned a key of the wrong size");
    return { keychain, key };
}
export function macKeychainKeyProvider(options: MacKeychainOptions = {}): VaultKeyProvider {
    const service = options.service ?? VAULT_KEY_SERVICE;
    const version = options.version ?? 1;
    const account = `master-key-v${version}`;
    const helper = options.helper ?? DEFAULT_VAULT_HELPER;
    const timeoutMs = options.timeoutMs ?? 5000;
    const platform = options.platform ?? process.platform;
    const selectors = ["--service", service, "--account", account];
    const run = (): HelperRun => {
        if (options.run)
            return options.run;
        if (platform !== "darwin")
            throw new VaultKeyError("unavailable", "the keychain key provider is macOS-only on this host");
        const found = helperOrNull(helper);
        if (!found)
            throw new VaultKeyError("unavailable", "the vault key helper is not installed for this user");
        return spawnHelper(found, timeoutMs);
    };
    return {
        id: "macos-keychain",
        locator: `macOS keychain · service ${service} · account ${account}`,
        version,
        async load() {
            const result = await run()("load", ["load", ...selectors], null);
            if (result.code !== VAULT_HELPER_EXIT.ok)
                throw failure(result.code);
            try {
                const { keychain, key } = parseHelperOutput(result.stdout, true);
                return { version, key: key!, keychain };
            }
            finally {
                result.stdout.fill(0);
            }
        },
        async create() {
            const key = randomBytes(VAULT_KEY_BYTES);
            const encoded = Buffer.from(key.toString("base64") + "\n", "utf8");
            let result: HelperResult;
            try {
                result = await run()("create", ["create", ...selectors], encoded);
            }
            catch (e) {
                key.fill(0);
                throw e;
            }
            finally {
                encoded.fill(0);
            }
            if (result.code !== VAULT_HELPER_EXIT.ok) {
                key.fill(0);
                if (result.code === VAULT_HELPER_EXIT.exists)
                    throw new VaultKeyError("denied", "a vault key already exists in this host's keychain; it is never replaced automatically");
                throw failure(result.code);
            }
            try {
                return { version, key, keychain: parseHelperOutput(result.stdout, false).keychain };
            }
            catch (e) {
                key.fill(0);
                throw e;
            }
            finally {
                result.stdout.fill(0);
            }
        },
    };
}
export const DEFAULT_VAULT_KEY_DIR = path.join(os.homedir(), ".earmark-vault");
export interface FileKeyOptions {
    dir?: string;
    version?: number;
    platform?: string;
}
export function fileKeyProvider(options: FileKeyOptions = {}): VaultKeyProvider {
    const dir = options.dir ?? DEFAULT_VAULT_KEY_DIR;
    const version = options.version ?? 1;
    const file = path.join(dir, `master-key-v${version}`);
    const platform = options.platform ?? process.platform;
    const own = (stat: fs.Stats) => typeof process.getuid !== "function" || stat.uid === process.getuid();
    const checkDir = () => {
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(dir);
        }
        catch {
            throw new VaultKeyError("missing", "no vault key directory exists on this host");
        }
        if (!stat.isDirectory() || !own(stat) || stat.mode & 0o077)
            throw new VaultKeyError("denied", "the vault key directory is not private to this user");
    };
    return {
        id: "linux-file",
        locator: `key file · ${file}`,
        version,
        async load() {
            if (platform !== "linux")
                throw new VaultKeyError("unavailable", "the file key provider is Linux-only on this host");
            checkDir();
            let fd: number;
            try {
                fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            }
            catch (e: any) {
                throw new VaultKeyError(e?.code === "ENOENT" ? "missing" : "denied", "the vault key file could not be opened");
            }
            const raw = Buffer.alloc(MAX_HELPER_OUTPUT + 1);
            try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || !own(stat) || stat.mode & 0o077)
                    throw new VaultKeyError("denied", "the vault key file is not private to this user");
                const length = fs.readSync(fd, raw, 0, raw.length, 0);
                const text = raw.subarray(0, length).toString("utf8").trim();
                if (text.length !== KEY_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text))
                    throw new VaultKeyError("unavailable", "the vault key file does not hold a key");
                const key = Buffer.from(text, "base64");
                if (key.length !== VAULT_KEY_BYTES) {
                    key.fill(0);
                    throw new VaultKeyError("unavailable", "the vault key file holds a key of the wrong size");
                }
                return { version, key, keychain: null };
            }
            finally {
                raw.fill(0);
                fs.closeSync(fd);
            }
        },
        async create() {
            if (platform !== "linux")
                throw new VaultKeyError("unavailable", "the file key provider is Linux-only on this host");
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            checkDir();
            const key = randomBytes(VAULT_KEY_BYTES);
            const encoded = Buffer.from(key.toString("base64") + "\n", "utf8");
            let fd: number;
            try {
                fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o400);
            }
            catch (e: any) {
                key.fill(0);
                encoded.fill(0);
                throw new VaultKeyError("denied", e?.code === "EEXIST" ? "a vault key already exists on this host; it is never replaced automatically" : "the vault key file could not be created");
            }
            try {
                fs.writeSync(fd, encoded);
                fs.fsyncSync(fd);
            }
            catch (e) {
                key.fill(0);
                throw e;
            }
            finally {
                encoded.fill(0);
                fs.closeSync(fd);
            }
            return { version, key, keychain: null };
        },
    };
}
export function hostVaultKeyProvider(platform = process.platform): VaultKeyProvider {
    return platform === "linux" ? fileKeyProvider() : macKeychainKeyProvider();
}
export function memoryKeyProvider(options: {
    key?: Buffer;
    version?: number;
    state?: VaultKeyProviderState;
    createState?: VaultKeyProviderState;
} = {}): VaultKeyProvider & {
    stored: Buffer | null;
    creates: number;
} {
    const version = options.version ?? 1;
    const self = {
        id: "memory-fake",
        locator: "in-memory fixture key (never a production custody path)",
        version,
        stored: options.key ?? null,
        creates: 0,
        async load(): Promise<VaultKeyMaterial> {
            if (options.state)
                throw new VaultKeyError(options.state, `fixture key is ${options.state}`);
            if (!self.stored)
                throw new VaultKeyError("missing", "fixture holds no key");
            return { version, key: Buffer.from(self.stored), keychain: null };
        },
        async create(): Promise<VaultKeyMaterial> {
            if (options.createState)
                throw new VaultKeyError(options.createState, `fixture refuses to create: ${options.createState}`);
            if (self.stored)
                throw new VaultKeyError("denied", "fixture already holds a key");
            self.creates += 1;
            self.stored = randomBytes(VAULT_KEY_BYTES);
            return { version, key: Buffer.from(self.stored), keychain: null };
        },
    };
    return self;
}
