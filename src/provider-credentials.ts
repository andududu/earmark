import { may, credentialChoice, type OutboundConfig } from "./outbound.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EARMARK_DIR } from "./config.js";
export const CREDENTIAL_PROVIDERS = ["openrouter", "openrouter-doctor", "elevenlabs"] as const;
export type CredentialProvider = typeof CREDENTIAL_PROVIDERS[number];
export const CREDENTIAL_STORE: Record<CredentialProvider, "owner_only_file" | "vault"> = {
    openrouter: "vault",
    "openrouter-doctor": "vault",
    elevenlabs: "vault",
};
export const vaultBacked = (provider: CredentialProvider): boolean => CREDENTIAL_STORE[provider] === "vault";
export const LEGACY_FILE_FALLBACK: ReadonlySet<CredentialProvider> = new Set<CredentialProvider>(["openrouter"]);
export const fileServes = (provider: CredentialProvider, vaultSaved: boolean): boolean => !vaultBacked(provider) || (LEGACY_FILE_FALLBACK.has(provider) && !vaultSaved);
export const LEGACY_FILE_IN_USE = "The key in use is the owner-only file saved here before keys were encrypted. Save the key again here to encrypt it; that file is then never read.";
export const VAULT_OPEN_FAILED = "An encrypted key is saved here but could not be opened on this machine just now, so nothing was sent. The older key file is never used instead.";
const MIN_VALUE = 16, MAX_VALUE = 512, MAX_FILE = 1024;
const VALUE = /^[\x21-\x7e]{16,512}$/;
const UNUSABLE = "needs owner-only permissions on this machine";
export class CredentialError extends Error {
    constructor(message: string, public status = 400) { super(message); }
}
export function credentialProvider(value: unknown): CredentialProvider {
    if (typeof value === "string" && (CREDENTIAL_PROVIDERS as readonly string[]).includes(value))
        return value as CredentialProvider;
    throw new CredentialError(`Unknown credential. Supported: ${CREDENTIAL_PROVIDERS.join(", ")}.`, 404);
}
export function credentialDirectory(root: string = EARMARK_DIR): string { return path.join(root, "credentials"); }
export function credentialPath(provider: CredentialProvider, root: string = EARMARK_DIR): string {
    return path.join(credentialDirectory(root), `${provider}.key`);
}
export function credentialDisabledPath(provider: CredentialProvider, root: string = EARMARK_DIR): string {
    return path.join(credentialDirectory(root), `${provider}.disabled`);
}
const owner = () => process.getuid?.();
const closeQuietly = (fd: number | undefined) => { if (fd !== undefined)
    try {
        fs.closeSync(fd);
    }
    catch { } };
const errorCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
function openDirectory(root: string, create: boolean): number | null {
    const directory = credentialDirectory(root);
    if (create) {
        try {
            fs.mkdirSync(path.dirname(directory), { recursive: true });
        }
        catch { }
        try {
            fs.mkdirSync(directory, { mode: 0o700 });
        }
        catch (e) {
            if (errorCode(e) !== "EEXIST")
                throw new CredentialError(`The credentials directory ${UNUSABLE}.`, 409);
        }
    }
    let fd: number | undefined;
    try {
        fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    }
    catch (e) {
        if (errorCode(e) === "ENOENT" && !create)
            return null;
        throw new CredentialError(`The credentials directory ${UNUSABLE}.`, 409);
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isDirectory() || stat.uid !== owner())
            throw new Error();
        if ((stat.mode & 0o077) !== 0) {
            if (!create)
                throw new Error();
            fs.fchmodSync(fd, 0o700);
            if ((fs.fstatSync(fd).mode & 0o077) !== 0)
                throw new Error();
        }
        return fd;
    }
    catch {
        closeQuietly(fd);
        throw new CredentialError(`The credentials directory ${UNUSABLE}.`, 409);
    }
}
export function readCredentialFile(file: string): string | null {
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    }
    catch (e) {
        if (errorCode(e) === "ENOENT")
            return null;
        throw new CredentialError(`The credential file ${UNUSABLE}.`, 409);
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner() || (stat.mode & 0o077) !== 0 ||
            stat.size < MIN_VALUE || stat.size > MAX_FILE)
            throw new Error();
        const buffer = Buffer.allocUnsafe(MAX_FILE + 1);
        let filled = 0;
        while (filled < buffer.length) {
            const got = fs.readSync(fd, buffer, filled, buffer.length - filled, null);
            if (got === 0)
                break;
            filled += got;
        }
        if (filled > MAX_FILE)
            throw new Error();
        const value = buffer.subarray(0, filled).toString("utf8").trim();
        buffer.fill(0);
        if (!VALUE.test(value))
            throw new Error();
        return value;
    }
    catch {
        throw new CredentialError(`The credential file ${UNUSABLE}.`, 409);
    }
    finally {
        closeQuietly(fd);
    }
}
export type CredentialFileState = {
    state: "usable";
    value: string;
} | {
    state: "missing";
} | {
    state: "unusable";
    reason: string;
};
export function inspectCredentialFile(provider: CredentialProvider, root: string = EARMARK_DIR): CredentialFileState {
    let fd: number | null = null;
    try {
        fd = openDirectory(root, false);
        if (fd === null)
            return { state: "missing" };
        const value = readCredentialFile(credentialPath(provider, root));
        return value === null ? { state: "missing" } : { state: "usable", value };
    }
    catch (e) {
        return { state: "unusable", reason: e instanceof CredentialError ? e.message : `The credential file ${UNUSABLE}.` };
    }
    finally {
        closeQuietly(fd ?? undefined);
    }
}
export function readProviderCredential(provider: CredentialProvider, root: string = EARMARK_DIR): string | null {
    const found = inspectCredentialFile(provider, root);
    if (found.state === "unusable")
        throw new CredentialError(found.reason, 409);
    return found.state === "usable" ? found.value : null;
}
export function writeAll(fd: number, content: string, write: (fd: number, buffer: Buffer, offset: number, length: number) => number = fs.writeSync): void {
    const payload = Buffer.from(content, "utf8");
    let written = 0;
    while (written < payload.length) {
        const got = write(fd, payload, written, payload.length - written);
        if (!(got > 0))
            throw new CredentialError("The credential could not be written completely.", 500);
        written += got;
    }
}
function writeFileAtomically(directoryFd: number, directory: string, name: string, content: string): void {
    const destination = path.join(directory, name);
    const temporary = path.join(directory, `.${name}.${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
        fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        writeAll(fd, content);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, destination);
        fs.fsyncSync(directoryFd);
    }
    finally {
        closeQuietly(fd);
        try {
            fs.rmSync(temporary, { force: true });
        }
        catch { }
    }
}
function existsAsEntry(file: string): boolean {
    try {
        fs.lstatSync(file);
        return true;
    }
    catch {
        return false;
    }
}
export function credentialValue(value: unknown): string {
    const key = typeof value === "string" ? value.trim() : "";
    if (!key)
        throw new CredentialError("Paste the key to save it.");
    if (!VALUE.test(key))
        throw new CredentialError(`A provider key is ${MIN_VALUE}-${MAX_VALUE} printable characters with no spaces. Check for a truncated or wrapped paste.`);
    return key;
}
export function deleteProviderCredential(provider: CredentialProvider, root: string = EARMARK_DIR): {
    removed: boolean;
} {
    const file = credentialPath(provider, root);
    const directoryFd = openDirectory(root, false);
    if (directoryFd === null)
        return { removed: false };
    try {
        const removed = existsAsEntry(file);
        fs.rmSync(file, { force: true });
        return { removed };
    }
    finally {
        closeQuietly(directoryFd);
    }
}
export function strayPlaintextFile(provider: CredentialProvider, root: string = EARMARK_DIR, vaultSaved = true): boolean {
    if (fileServes(provider, vaultSaved))
        return false;
    const directoryFd = openDirectory(root, false);
    if (directoryFd === null)
        return false;
    try {
        return existsAsEntry(credentialPath(provider, root));
    }
    catch {
        return false;
    }
    finally {
        closeQuietly(directoryFd);
    }
}
export type CredentialDisabledState = "on" | "off" | "unreadable";
export function credentialDisabledState(provider: CredentialProvider, root: string = EARMARK_DIR): CredentialDisabledState {
    let directoryFd: number | null = null;
    try {
        directoryFd = openDirectory(root, false);
        if (directoryFd === null)
            return "on";
        fs.lstatSync(credentialDisabledPath(provider, root));
        return "off";
    }
    catch (e) {
        return errorCode(e) === "ENOENT" ? "on" : "unreadable";
    }
    finally {
        closeQuietly(directoryFd ?? undefined);
    }
}
export function credentialDisabled(provider: CredentialProvider, root: string = EARMARK_DIR): boolean {
    return credentialDisabledState(provider, root) !== "on";
}
export function setCredentialDisabled(provider: CredentialProvider, disabled: boolean, root: string = EARMARK_DIR): {
    disabled: boolean;
    disabled_at: string | null;
} {
    const marker = credentialDisabledPath(provider, root);
    if (!disabled) {
        const directoryFd = openDirectory(root, false);
        if (directoryFd === null)
            return { disabled: false, disabled_at: null };
        try {
            fs.rmSync(marker, { force: true });
            if (existsAsEntry(marker))
                throw new CredentialError("The off switch could not be cleared.", 409);
            return { disabled: false, disabled_at: null };
        }
        finally {
            closeQuietly(directoryFd);
        }
    }
    const directoryFd = openDirectory(root, true)!;
    try {
        writeFileAtomically(directoryFd, credentialDirectory(root), `${provider}.disabled`, "");
        if (credentialDisabledState(provider, root) === "on")
            throw new CredentialError("The off switch could not be set.", 409);
        return { disabled: true, disabled_at: disabledAt(provider, root) };
    }
    finally {
        closeQuietly(directoryFd);
    }
}
function disabledAt(provider: CredentialProvider, root: string): string | null {
    try {
        return fs.lstatSync(credentialDisabledPath(provider, root)).mtime.toISOString();
    }
    catch {
        return null;
    }
}
export type CredentialSignals = {
    provider: CredentialProvider;
    disabled: CredentialDisabledState;
    envPresent: boolean;
    file: CredentialFileState["state"];
    fileReason: string | null;
    legacyPresent: boolean;
    vaultSaved?: boolean;
    vaultUsable?: "last_observed_ready" | "unknown" | "unusable";
};
export type CredentialDecision = {
    source: "env" | "settings_file" | "vault" | "legacy_config" | null;
    reason: string | null;
};
export function credentialDecision(signals: CredentialSignals): CredentialDecision {
    const variable = envVariable(signals.provider);
    if (signals.disabled !== "on")
        return { source: null, reason: signals.disabled === "unreadable"
                ? "The off switch for this provider cannot be read, so it is treated as off. Check the credentials directory on this machine."
                : `This provider is turned off in Settings. The saved key is kept${signals.envPresent || signals.legacyPresent ? ", and so are the other sources, but none is used" : ""}.` };
    if (signals.envPresent)
        return { source: "env", reason: `${variable} in the hub's environment is in use; it overrides a key saved here.` };
    if (signals.vaultSaved) {
        if (signals.vaultUsable === "last_observed_ready")
            return { source: "vault", reason: null };
        return { source: null, reason: signals.vaultUsable === "unknown"
                ? "An encrypted key is saved here, but this machine's encryption key has not been used since the hub started, so it is not known to be usable yet."
                : "An encrypted key is saved here, but this machine's encryption key is unavailable, so it cannot be used." };
    }
    if (signals.file === "unusable")
        return { source: null, reason: signals.fileReason };
    if (signals.file === "usable")
        return { source: "settings_file", reason: null };
    if (signals.legacyPresent)
        return { source: "legacy_config", reason: "No key is saved here; the classifier is still using the key in config.json." };
    return { source: null, reason: "No key is saved on this machine yet. Save one in Settings, or set " + variable + "." };
}
export const STRAY_PLAINTEXT = "A plaintext key file from an earlier version is still on this machine. It is never read, and deleting the key here removes it.";
export type CredentialStatus = {
    provider: CredentialProvider;
    settings_key_configured: boolean;
    disabled: boolean;
    disabled_at: string | null;
    effective_source: "env" | "settings_file" | "vault" | "legacy_config" | null;
    effective_available: boolean;
    path: string | null;
    updated_at: string | null;
    reason: string | null;
    stray_plaintext_file: boolean;
    env_override: boolean;
    legacy_inline_key: boolean;
    precedence: typeof CREDENTIAL_PRECEDENCE;
    storage: {
        kind: "owner_only_file" | "sqlite-aead-envelope";
        encrypted: boolean;
        interim: boolean;
    };
};
export const CREDENTIAL_PRECEDENCE = ["env", "vault", "settings_file", "legacy_config"] as const;
export function credentialStatus(provider: CredentialProvider, options: {
    legacyInlineKey?: boolean;
    env?: NodeJS.ProcessEnv;
    root?: string;
    vault?: {
        saved: boolean;
        usable: "last_observed_ready" | "unknown" | "unusable";
        updated_at?: string | null;
    };
} = {}): CredentialStatus {
    const root = options.root ?? EARMARK_DIR, file = credentialPath(provider, root);
    const env = options.env ?? process.env, variable = envVariable(provider);
    const envPresent = typeof env[variable] === "string" && env[variable]!.trim() !== "";
    const legacy = provider === "openrouter" && options.legacyInlineKey === true;
    const disabled = credentialDisabledState(provider, root);
    const vaultSaved = options.vault?.saved === true, serves = fileServes(provider, vaultSaved);
    const found: CredentialFileState = serves ? inspectCredentialFile(provider, root) : { state: "missing" };
    const stray = strayPlaintextFile(provider, root, vaultSaved);
    const decision = credentialDecision({ provider, disabled, envPresent, file: found.state,
        fileReason: found.state === "unusable" ? found.reason : null, legacyPresent: legacy,
        vaultSaved, vaultUsable: options.vault?.usable });
    const vault = vaultBacked(provider);
    let updated: string | null = null;
    if (vault && vaultSaved)
        updated = options.vault?.updated_at ?? null;
    else if (found.state === "usable")
        try {
            updated = fs.lstatSync(file).mtime.toISOString();
        }
        catch { }
    const legacyInUse = vault && decision.source === "settings_file";
    return { provider,
        settings_key_configured: vault ? options.vault?.saved === true : found.state === "usable",
        disabled: disabled !== "on",
        disabled_at: disabled === "off" ? disabledAt(provider, root) : null,
        effective_source: decision.source, effective_available: decision.source !== null,
        path: serves ? file : null,
        updated_at: updated,
        reason: stray ? (decision.reason ? `${decision.reason} ${STRAY_PLAINTEXT}` : STRAY_PLAINTEXT) : legacyInUse ? LEGACY_FILE_IN_USE : decision.reason,
        stray_plaintext_file: stray,
        env_override: envPresent, legacy_inline_key: legacy,
        precedence: CREDENTIAL_PRECEDENCE,
        storage: vault
            ? { kind: "sqlite-aead-envelope", encrypted: true, interim: false }
            : { kind: "owner_only_file", encrypted: false, interim: true } };
}
const ENV_VARIABLES: Record<CredentialProvider, string> = { openrouter: "OPENROUTER_API_KEY",
    "openrouter-doctor": "OPENROUTER_DOCTOR_API_KEY", elevenlabs: "ELEVENLABS_API_KEY" };
export function envVariable(provider: CredentialProvider): string { return ENV_VARIABLES[provider]; }
export type ResolvedKey = {
    key: string | null;
    source: "env" | "settings_file" | "vault" | "legacy_config" | null;
    disabled: boolean;
    reason: string | null;
};
export type OpenRouterVaultSource = {
    saved: boolean;
    usable: "last_observed_ready" | "unknown" | "unusable";
    open: () => Promise<string>;
};
export function inlineClassifierKey(config: OutboundConfig | null | undefined, provider: "anthropic" | "openrouter"): string | null {
    const classifier = config?.classifier;
    return classifier?.provider === provider && typeof classifier.apiKey === "string" ? classifier.apiKey.trim() || null : null;
}
export async function resolveOpenRouterKey(config: OutboundConfig | null | undefined, options: {
    env?: NodeJS.ProcessEnv;
    root?: string;
    vault?: OpenRouterVaultSource | null;
} = {}): Promise<ResolvedKey> {
    if (!may("openrouter", config))
        return { key: null, source: null, disabled: true, reason: "OpenRouter is off; choose its service and credential source in outbound settings (docs/outbound-services.md)." };
    const env = options.env ?? process.env, root = options.root ?? EARMARK_DIR;
    const choice = credentialChoice("openrouter", config);
    const legacy = choice !== "environment" ? inlineClassifierKey(config, "openrouter") ?? "" : "";
    const fromEnv = (choice === "environment" || choice === "configured-or-environment") && typeof env.OPENROUTER_API_KEY === "string" ? env.OPENROUTER_API_KEY.trim() : "";
    const disabled = credentialDisabledState("openrouter", root);
    if (choice === "environment")
        return disabled === "on" && fromEnv
            ? { key: fromEnv, source: "env", disabled: false, reason: null }
            : { key: null, source: null, disabled: disabled !== "on", reason: "The chosen OpenRouter environment credential is unavailable or disabled." };
    const vaultSaved = options.vault?.saved === true;
    const found: CredentialFileState = fileServes("openrouter", vaultSaved) ? inspectCredentialFile("openrouter", root) : { state: "missing" };
    const decision = credentialDecision({ provider: "openrouter", disabled, envPresent: fromEnv !== "",
        file: found.state, fileReason: found.state === "unusable" ? found.reason : null, legacyPresent: legacy !== "",
        vaultSaved, vaultUsable: options.vault?.usable });
    if (decision.source === "vault") {
        try {
            const key = await options.vault!.open();
            return { key, source: "vault", disabled: false, reason: null };
        }
        catch {
            return { key: null, source: null, disabled: false, reason: VAULT_OPEN_FAILED };
        }
    }
    const key = decision.source === "env" ? fromEnv
        : decision.source === "settings_file" ? (found as {
            value: string;
        }).value
            : decision.source === "legacy_config" ? legacy
                : null;
    return { key, source: decision.source, disabled: disabled !== "on",
        reason: key === null ? decision.reason : null };
}
export async function resolveDoctorKey(options: {
    env?: NodeJS.ProcessEnv;
    root?: string;
    vault?: OpenRouterVaultSource | null;
} = {}): Promise<ResolvedKey> {
    const env = options.env ?? process.env, root = options.root ?? EARMARK_DIR, provider = "openrouter-doctor" as const;
    const variable = env[envVariable(provider)], fromEnv = typeof variable === "string" ? variable.trim() : "";
    const disabled = credentialDisabledState(provider, root);
    const decision = credentialDecision({ provider, disabled, envPresent: fromEnv !== "", file: "missing", fileReason: null,
        legacyPresent: false, vaultSaved: options.vault?.saved === true, vaultUsable: options.vault?.usable });
    if (decision.source === "vault") {
        try {
            return { key: await options.vault!.open(), source: "vault", disabled: false, reason: null };
        }
        catch {
            return { key: null, source: null, disabled: false, reason: VAULT_OPEN_FAILED };
        }
    }
    if (decision.source === "env")
        return { key: fromEnv, source: "env", disabled: false, reason: null };
    return { key: null, source: null, disabled: disabled !== "on", reason: decision.reason };
}
