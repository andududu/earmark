import type { OutboundSettings } from "./outbound.js";
export type Harness = "claude-code" | "codex" | "opencode" | "openclaw" | "antigravity" | "api";
export interface UsageEvent {
    key: string;
    sessionKey: string;
    ts: string;
    harness: Harness;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheW5mTokens: number;
    cacheW1hTokens: number;
    cachedInputTokens: number;
    reasoningTokens: number;
    sidechain: boolean;
    costUsd?: number | null;
}
export interface PromptEntry {
    ts: string;
    text: string;
}
export interface TailEntry {
    ts: string;
    role: "user" | "assistant" | "tool";
    text: string;
}
export const TAIL_MAX = 60;
export const TAIL_TEXT_MAX = 400;
export function pushTail(tail: TailEntry[], entry: TailEntry): void {
    if (!entry.text)
        return;
    if (tail.slice(-6).some((t) => t.role === entry.role && t.text === entry.text))
        return;
    tail.push(entry);
    if (tail.length > TAIL_MAX)
        tail.splice(0, tail.length - TAIL_MAX);
}
export interface SessionMeta {
    sessionKey: string;
    harness: Harness;
    sessionUuid: string;
    cwd: string | null;
    ownCwd?: string | null;
    subagentUuid?: string;
    pathEvidence?: import("./path-evidence.js").SessionPathEvidence | null;
    gitRemote: string | null;
    gitBranch: string | null;
    title: string | null;
    firstPrompt: string | null;
    promptSamples: string[];
    prompts: PromptEntry[];
    tail?: TailEntry[];
    marker?: {
        dir: string;
        project: string;
        description?: string;
    } | null;
    tmux?: string | null;
    startedAt: string | null;
    lastAt: string | null;
    modelMain: string | null;
}
export interface MachineInfo {
    platform: string;
    arch: string;
    ips: string[];
}
export interface HarnessState {
    ts: string;
    harness: Harness;
    planType: string | null;
    usedPercent: number | null;
    windowMinutes: number | null;
    resetsAt: string | null;
}
export interface IngestBatch {
    machineName: string;
    machineInfo?: MachineInfo;
    harnessState?: HarnessState[];
    agentVersion?: string;
    spoolReplay?: boolean;
    events: UsageEvent[];
    sessions: SessionMeta[];
    policyPaths?: import("./path-evidence.js").PolicyPathPage;
    conversationSchemaVersion?: 1;
    conversation?: import("./conversation-types.js").ConversationMessage[];
}
export interface PricingRow {
    model: string;
    inputPerMtok: number;
    outputPerMtok: number;
    cacheReadPerMtok: number | null;
    cacheW5mPerMtok: number | null;
    cacheW1hPerMtok: number | null;
    cachedInputPerMtok: number | null;
    estimated: boolean;
}
export interface EarmarkConfig {
    residentState?: {
        allowWorkspaceMigration?: boolean;
    };
    residentProofMode?: "observe" | "enforce";
    
    hubPerformance?: {
        enabled?: boolean;
    };
    role: "hub" | "agent";
    hub: {
        url: string;
        token: string | null;
        host: string;
        port: number;
        tailscale: boolean;
        password: string | null;
        publicOrigin?: string | null;
        extraOrigins?: string[] | null;
        trustLoopbackProxy?: boolean;
        publicGuest?: {
            port: number;
            url?: string | null;
        } | null;
        guestPinnedContacts?: string[];
        guestOwnerContacts?: string[];
    };
    classifier: {
        enabled: boolean;
        provider: "anthropic" | "openrouter" | null;
        model: string;
        apiKey: string | null;
        minConfidence: number;
        allowLlm: boolean;
        notice?: string;
    };
    sources: {
        claudeCode: boolean;
        codex: boolean;
        opencode: boolean;
        openclaw: boolean;
        antigravity?: boolean;
        files?: string[];
    };
    conversation?: {
        enabled: boolean;
    };
    subscriptionAlerts?: Record<string, unknown>;
    outbound?: OutboundSettings;
    wikiAutoformat?: {
        enabled?: boolean;
        model?: string;
    };
    subscriptionLoginFacts?: boolean;
    subscriptionUsage?: {
        antigravity?: boolean;
        claudeStatus?: boolean;
        codexStatus?: boolean;
    };
    toolDiscovery?: {
        loginShell?: boolean;
    };
    wikiUpkeep?: boolean;
    ownerMailWatch?: boolean;
    looseEnds?: {
        enabled?: boolean;
    };
    deviceChecks?: {
        intervalMinutes?: number;
        googleAccounts?: {
            enabled?: boolean;
        };
    };
    agentJobReportTo?: string | null;
    deviceJobs?: {
        enabled?: boolean;
        killed?: boolean;
        postingReminders?: {
            machine: string;
            directory: string;
            recipient: string;
            m1: string;
            m2: string;
            policy: {
                script: string;
                timeZone: string;
                m1: {
                    name: string;
                    hour: number;
                };
                m2: {
                    name: string;
                    hour: number;
                };
            };
        };
    };
    autoUpdate?: {
        enabled?: boolean;
    };
    secrets?: {
        gcp?: {
            project: string;
            account?: string | null;
        };
        onePasswordItem?: string;
    };
    subscriptionWatchdog?: Record<string, unknown>;
    residentDoctor?: Record<string, unknown>;
    deployWatch?: {
        enabled?: boolean;
    };
    fleetCheckin?: Record<string, unknown>;
    secondPass?: {
        beforeSend?: boolean;
        afterAnswer?: boolean;
        exclude?: string[];
        minAnswerChars?: number;
        recentMinutes?: number;
        cooldownMinutes?: number;
        settleSeconds?: number;
    };
    backupAlertTo?: string | null;
    hubHealth?: {
        enabled?: boolean;
        alertTo?: string | null;
    };
    forYou?: {
        themes?: boolean;
        owed?: boolean;
        assistantRelay?: "note" | "chat" | "off";
    };
    forYouReminders?: Record<string, unknown>;
    
    
    stuckPrompts?: {
        alertText?: "full" | "short";
        autoDismiss?: boolean;
        fastWatch?: boolean;
        feedbackCardDismiss?: boolean;
        destructiveNo?: boolean;
    };
    
    updateQuiet?: Record<string, unknown>;
    transcriptRoots?: {
        claude?: string[];
        codex?: string[];
    };
    wakes?: {
        allowUnregistered?: boolean;
    };
    staleDrafts?: {
        enabled?: boolean;
        clearAfterMinutes?: number;
    };
    swarm?: {
        workerMachines?: unknown;
    };
    launch?: {
        bypassToolApprovals?: boolean;
        claudeCloudMemory?: "ask" | "not_now";
        codexLongContextSessions?: string[];
        
        claudeModel?: string | null;
        codexModel?: string | null;
        claudePace?: boolean;
        workPolicy?: boolean;
        codexSignInRestart?: boolean;
        handoverOpenRouter?: boolean;
    };
    audio?: {
        keyFile?: string | null;
        voiceId?: string | null;
        model?: string | null;
        local?: unknown;
        stt?: {
            local?: unknown;
        };
    };
    calls?: {
        responder?: {
            enabled?: boolean;
            model?: string;
            monthlyCapUsd?: number;
            dailyCapUsd?: number;
        };
        recording?: unknown;
    };
    meetings?: unknown;
    dictate?: unknown;
    vaultLogins?: {
        agentMachines?: unknown;
    };
    push?: {
        enabled?: boolean;
        subject?: string;
        timeZone?: string;
    };
    machineName: string;
}
