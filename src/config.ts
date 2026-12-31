import { preserveExplicitOutbound } from "./outbound.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { EarmarkConfig } from "./types.js";
export const EARMARK_DIR = path.join(os.homedir(), ".earmark");
export const CONFIG_PATH = path.join(EARMARK_DIR, "config.json");
export const KNOWLEDGE_PATH = path.join(EARMARK_DIR, "knowledge.git");
export const DB_PATH = path.join(EARMARK_DIR, "earmark.db");
export const SPOOL_DIR = path.join(EARMARK_DIR, "spool");
const DEFAULTS: EarmarkConfig = {
    role: "hub",
    outbound: { services: {}, uses: {} },
    hub: { url: "http://127.0.0.1:4747", token: null, host: "127.0.0.1", port: 4747, tailscale: false, password: null, publicOrigin: null, extraOrigins: [], trustLoopbackProxy: false },
    classifier: {
        enabled: true,
        provider: null,
        model: "claude-haiku-4-5",
        apiKey: null,
        minConfidence: 0.6,
        notice: "Enabling model classification sends working folders, titles, prompts, project descriptions and corrections to your named Anthropic or OpenRouter provider, billed to your API account.",
        allowLlm: false,
    },
    forYou: { themes: true, owed: true, assistantRelay: "note" },
    deviceChecks: { googleAccounts: { enabled: false } },
    sources: { claudeCode: true, codex: true, opencode: true, openclaw: false, antigravity: true },
    launch: { claudeModel: null, codexModel: null, codexSignInRestart: false },
    audio: { keyFile: null, voiceId: null, model: null },
    machineName: os.hostname().replace(/\.local$/, ""),
};
const pendingOutbound = new WeakSet<EarmarkConfig>();
export function loadConfig(): EarmarkConfig {
    fs.mkdirSync(EARMARK_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(CONFIG_PATH)) {
        saveConfig(DEFAULTS);
        return structuredClone(DEFAULTS);
    }
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw new Error("Expected a settings object");
        const migrated = preserveExplicitOutbound(raw);
        const merged = deepMerge(structuredClone(DEFAULTS) as unknown as Record<string, unknown>, raw);
        const cfg = merged as unknown as EarmarkConfig;
        if (migrated)
            pendingOutbound.add(cfg);
        return cfg;
    }
    catch (e) {
        console.error(`earmark: could not read settings at ${CONFIG_PATH}; using local-only defaults.`);
        return structuredClone(DEFAULTS);
    }
}
export function saveConfig(cfg: EarmarkConfig): void {
    fs.mkdirSync(EARMARK_DIR, { recursive: true, mode: 0o700 });
    const temporary = path.join(EARMARK_DIR, `.config-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
        fd = fs.openSync(temporary, "wx", 0o600);
        fs.writeFileSync(fd, JSON.stringify(cfg, null, 2));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, CONFIG_PATH);
    }
    finally {
        if (fd !== undefined)
            try {
                fs.closeSync(fd);
            }
            catch { }
        try {
            fs.unlinkSync(temporary);
        }
        catch { }
    }
}
export function savePendingOutboundChoices(cfg: EarmarkConfig, stored: {
    telegramEnabled?: boolean;
} = {}): boolean {
    if (!pendingOutbound.has(cfg))
        return false;
    if (stored.telegramEnabled) {
        cfg.outbound ??= {};
        cfg.outbound.services ??= {};
        cfg.outbound.uses ??= {};
        cfg.outbound.services.telegram ??= { enabled: true, credential: "configured" };
        cfg.outbound.uses.telegram ??= { enabled: true, service: "telegram" };
    }
    saveConfig(cfg);
    pendingOutbound.delete(cfg);
    console.error("earmark: saved explicit external-service choices; old classifier defaults and omitted permissions remain off.");
    return true;
}
function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>) {
    for (const [k, v] of Object.entries(over)) {
        if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") {
            deepMerge(base[k] as Record<string, unknown>, v as Record<string, unknown>);
        }
        else if (v !== undefined) {
            base[k] = v;
        }
    }
    return base;
}
