export const OUTBOUND_USES = ["classifier", "summary", "voice-catalog", "wiki-format", "call-responder", "watchdog", "doctor", "handover", "speech", "transcription", "speech-local", "transcription-local", "speech-fallback", "transcription-fallback", "health-probe", "dictation-cleanup", "push", "web-preview", "service-probe", "update-check", "telegram"] as const;
export type OutboundUse = typeof OUTBOUND_USES[number];
export type Service = "anthropic" | "openrouter" | "openrouter-doctor" | "elevenlabs" | "local-speech" | "web-push" | "web" | "updates" | "telegram";
export type CredentialChoice = "configured" | "environment" | "none" | "configured-or-environment";
export interface OutboundSettings {
    services?: Partial<Record<Service, {
        enabled?: boolean;
        credential?: CredentialChoice;
    }>>;
    uses?: Partial<Record<OutboundUse, {
        enabled?: boolean;
        service?: Service;
    }>>;
    migrated?: boolean;
}
export type OutboundConfig = {
    outbound?: OutboundSettings;
    classifier?: {
        enabled?: unknown;
        allowLlm?: unknown;
        provider?: unknown;
        apiKey?: unknown;
    } | null;
    wikiAutoformat?: {
        enabled?: unknown;
    } | null;
    subscriptionUsage?: {
        antigravity?: unknown;
        claudeStatus?: unknown;
        codexStatus?: unknown;
    } | null;
    toolDiscovery?: {
        loginShell?: unknown;
    } | null;
    hub?: {
        tailscale?: unknown;
    } | null;
};
const target: Record<Exclude<OutboundUse, "classifier" | "summary">, Service> = {
    "voice-catalog": "elevenlabs", "wiki-format": "openrouter", "call-responder": "openrouter", watchdog: "openrouter-doctor", doctor: "openrouter-doctor", handover: "openrouter",
    speech: "elevenlabs", transcription: "elevenlabs", "speech-local": "local-speech", "transcription-local": "local-speech",
    "speech-fallback": "elevenlabs", "transcription-fallback": "elevenlabs", "health-probe": "local-speech", "dictation-cleanup": "local-speech", push: "web-push",
    "web-preview": "web", "service-probe": "web", "update-check": "updates", telegram: "telegram",
};
function classifierProvider(cfg: OutboundConfig | null | undefined): Service | null {
    const cl = cfg?.classifier;
    return cl?.enabled === true && cl.allowLlm === true && (cl.provider === "anthropic" || cl.provider === "openrouter") ? cl.provider : null;
}
export function credentialChoice(provider: Service, cfg: OutboundConfig | null | undefined): CredentialChoice | null {
    const entry = cfg?.outbound?.services?.[provider];
    if (entry !== undefined) {
        if (["anthropic", "openrouter", "openrouter-doctor"].includes(provider) && entry?.credential === "none")
            return null;
        if (["elevenlabs", "telegram"].includes(provider) && entry?.credential !== "configured")
            return null;
        if (["local-speech", "web-push", "web", "updates"].includes(provider) && entry?.credential !== "none")
            return null;
    }
    if (entry !== undefined)
        return entry?.enabled === true && ["configured", "environment", "none", "configured-or-environment"].includes(entry.credential ?? "") ? entry.credential! : null;
    return null;
}
export function may(kind: OutboundUse | "openrouter" | "usage-google" | "usage-claude" | "usage-codex" | "login-shell" | "tailnet-listener", cfg: OutboundConfig | null | undefined): boolean {
    if (kind === "login-shell")
        return cfg?.toolDiscovery?.loginShell === true;
    if (kind === "usage-claude")
        return cfg?.subscriptionUsage?.claudeStatus === true;
    if (kind === "usage-codex")
        return cfg?.subscriptionUsage?.codexStatus === true;
    if (kind === "summary") {
        const service = cfg?.classifier?.provider, use = cfg?.outbound?.uses?.summary;
        return (service === "anthropic" || service === "openrouter") && use?.enabled === true && use.service === service && credentialChoice(service, cfg) !== null;
    }
    if (kind === "usage-google")
        return cfg?.subscriptionUsage?.antigravity === true;
    if (kind === "tailnet-listener")
        return cfg?.hub?.tailscale === true;
    if (kind === "openrouter")
        return credentialChoice("openrouter", cfg) !== null;
    if (kind === "classifier") {
        const provider = classifierProvider(cfg);
        const use = cfg?.outbound?.uses?.classifier;
        return provider !== null && credentialChoice(provider, cfg) !== null &&
            use?.enabled === true && use.service === provider;
    }
    if (kind === "wiki-format" && cfg?.wikiAutoformat?.enabled === false)
        return false;
    const use = cfg?.outbound?.uses?.[kind];
    return use?.enabled === true && use.service === target[kind] && credentialChoice(use.service, cfg) !== null;
}
export function credentialPermits(provider: Service, cfg: OutboundConfig, source: string): boolean {
    const choice = credentialChoice(provider, cfg);
    return choice === "configured-or-environment" ||
        (choice === "configured" && source !== "env") || (choice === "environment" && source === "env");
}
export function outboundFetch(kind: OutboundUse, cfg: OutboundConfig, send: typeof fetch = globalThis.fetch, credential?: {
    service: Service;
    source: string;
}): typeof fetch {
    return (async (...args: Parameters<typeof fetch>) => {
        if (!may(kind, cfg))
            throw new Error(`External ${kind} is off; choose its service and credential in outbound settings.`);
        if (credential && (!credentialPermits(credential.service, cfg, credential.source) ||
            ((kind === "classifier" || kind === "summary") && cfg.classifier?.provider !== credential.service)))
            throw new Error("The selected provider or credential changed; nothing was sent.");
        return send(...args);
    }) as typeof fetch;
}
export function preserveExplicitOutbound(raw: Record<string, any>): boolean {
    if (Object.hasOwn(raw, "outbound"))
        return false;
    const next: OutboundSettings = { services: {}, uses: {}, migrated: true };
    const use = (kind: OutboundUse, service: Service, credential: CredentialChoice = "configured") => {
        next.services![service] ??= { enabled: true, credential };
        next.uses![kind] = { enabled: true, service };
    };
    if (raw.classifier?.allowLlm === true)
        raw.classifier = { ...raw.classifier, allowLlm: false };
    if (raw.wikiAutoformat?.enabled === true)
        use("wiki-format", "openrouter");
    if (raw.calls?.responder?.enabled === true)
        use("call-responder", "openrouter");
    if (raw.launch?.handoverOpenRouter === true)
        use("handover", "openrouter");
    if (raw.subscriptionWatchdog?.enabled === true && raw.subscriptionWatchdog?.diagnosis?.enabled === true)
        use("watchdog", "openrouter-doctor");
    if (raw.residentDoctor?.enabled === true)
        use("doctor", "openrouter-doctor");
    if (typeof raw.audio?.local?.url === "string" && raw.audio.local.url.trim())
        use("speech-local", "local-speech", "none");
    if (typeof raw.audio?.stt?.local?.url === "string" && raw.audio.stt.local.url.trim())
        use("transcription-local", "local-speech", "none");
    if (raw.push?.enabled === true)
        use("push", "web-push", "none");
    if (raw.dictationCleanup?.cleaner?.url && ["on", "dry_run"].includes(raw.dictationCleanup.mode))
        use("dictation-cleanup", "local-speech", "none");
    raw.outbound = next;
    return true;
}
export function credentialEnvironment(provider: Service, cfg: OutboundConfig): NodeJS.ProcessEnv {
    return new Proxy({}, { get: (_target, key) => {
            const choice = credentialChoice(provider, cfg);
            return choice === "environment" || choice === "configured-or-environment" ? process.env[key as string] : undefined;
        } });
}
