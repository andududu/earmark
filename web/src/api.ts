import { parseResidentChat } from "./residentChatShape";
import type { InputSummary } from "./inputProvenance";
import type { DictationEvidence } from "./dictationSegments";
import type { MessageDictation } from "./components/DictatedChip";
import { parseStatsReport } from "./statsShape";
import { parseLeadMetrics } from "./leadMetricsShape";
import { rememberResponse } from "./lastKnown";
import { takeEarly } from "./earlyFetch";
import { forget, lastKnown, readShared } from "./liveRead";
import { mergeDirectory } from "./directoryMerge";
const AGENTS_READ = "api:ledger-agents", AGENTS_ALL = "api:ledger-agents-all";
export const AGENTS_SHARE_MS = 2000, AGENTS_ALL_MS = 10 * 60000;
export const DIRECTORY_COMPLETE = "earmark:directory-complete";
export type IgnoredFolder = {
    id: number;
    machine: string;
    path: string;
    created_at: string;
};
export type MessageScope = "messages:read" | "messages:write";
export type GuestScope = MessageScope | "attachments:write";
export type AccessToken = {
    id: number;
    name: string;
    agent_handle: string;
    token_prefix: string;
    scopes: GuestScope[];
    channels: string[];
    peers: string[];
    created_at: string;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
};
export type NewAccessToken = {
    name: string;
    agent_handle: string;
    display_name: string;
    scopes: MessageScope[];
    channels?: string[];
    peers?: string[];
    expires_at: string | null;
};
export interface Overview {
    from: string;
    to: string;
    totals: {
        n: number;
        cost: number;
        input: number;
        output: number;
        cache_read: number;
        cache_write: number;
    };
    byProjectDay: Array<{
        day: string;
        project: string;
        cost: number;
    }>;
    byHarness: Array<{
        harness: string;
        cost: number;
        output_tokens: number;
        sessions: number;
    }>;
    byModel: Array<{
        model: string;
        cost: number;
        input_all: number;
        output_tokens: number;
    }>;
    byProject: Array<{
        project: string;
        project_id: number | null;
        cost: number;
        sessions: number;
    }>;
}
export interface LeadMetrics {
    generated_at: string;
    days: number;
    helpers: {
        launches: number;
        tasks: number;
        median: number;
        max: number;
        five_plus: number;
        other_leads: number;
        leads: {
            handle: string;
            launches: number;
            tasks: number;
            max: number;
            five_plus: number;
        }[];
    };
    idle: {
        minutes: number;
        passes: number;
        since: string | null;
        leads: {
            handle: string;
            minutes: number;
        }[];
    };
    corrections: {
        week: string;
        count: number;
    }[];
}
export interface StatsUsage {
    cost: number;
    tokens: number;
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    sessions: number;
}
export interface StatsRow extends StatsUsage {
    key: string;
    label: string;
}
export interface StatsAgentRow extends StatsUsage {
    handle: string;
    name: string;
    machine: string | null;
    harness: string | null;
}
export interface StatsReport {
    generated_at: string;
    days: number;
    tz: number;
    from: string;
    to: string;
    refreshing?: boolean;
    refresh_error?: boolean;
    validated_at?: string;
    hours?: number | null;
    glance: {
        today: StatsUsage;
        week: StatsUsage;
        month: StatsUsage;
    };
    by_day: Array<{
        day: string;
        cost: number;
        tokens: number;
        by_harness: Record<string, number>;
    }>;
    totals: StatsUsage;
    by_agent: StatsAgentRow[];
    unregistered: StatsUsage;
    other_agents?: StatsUsage & {
        agents: number;
    };
    unpriced?: Array<{
        model: string;
        tokens: number;
        sessions: number;
    }>;
    by_harness: StatsRow[];
    by_model: StatsRow[];
    by_device: StatsRow[];
    by_project: StatsRow[];
}
export interface Project {
    id: number;
    name: string;
    description: string | null;
    auto: number;
    archived: number;
    hidden: number;
    ignored: number;
    sessions: number;
    cost_total: number;
    cost_7d: number;
    cost_30d: number;
    last_active: string | null;
}
export interface Session {
    can_revive?: number;
    can_force_revive?: number;
    agent_name?: string | null;
    id: string;
    harness: string;
    cwd: string | null;
    git_remote: string | null;
    git_branch: string | null;
    title: string | null;
    first_prompt: string | null;
    started_at: string | null;
    last_at: string | null;
    model_main: string | null;
    machine: string;
    machine_info: string | null;
    project_id: number | null;
    project: string | null;
    assign_source: string | null;
    confidence: number | null;
    cost: number;
    output_tokens: number;
    tags_json: string | null;
    session_uuid: string;
    tmux_target: string | null;
}
export interface BreakdownRow {
    name: string;
    cost: number;
    output_tokens: number;
    input_all: number;
    sessions: number;
}
export interface Breakdown {
    totals: {
        cost: number;
        input_tokens: number;
        output_tokens: number;
        cache_read: number;
        cache_write: number;
        sessions: number;
    };
    byModel: BreakdownRow[];
    byHarness: BreakdownRow[];
    byMachine: BreakdownRow[];
    byDay: Array<{
        day: string;
        cost: number;
    }>;
}
export interface Machine {
    id: number;
    name: string;
    info_json: string | null;
    agent_version: string | null;
    created_at: string;
    last_seen: string | null;
    has_token: number;
    sessions: number;
    cost_total: number;
}
export interface Service {
    id: number;
    machine: string;
    name: string;
    description: string | null;
    port: number | null;
    url: string | null;
    owner: string | null;
    status: "up" | "down" | "unknown";
    registered_at: string;
    last_up: string | null;
    checked_at: string | null;
    href: string | null;
}
export interface PricingRow {
    model: string;
    input_per_mtok: number;
    output_per_mtok: number;
    cache_read_per_mtok: number | null;
    cache_w5m_per_mtok: number | null;
    cache_w1h_per_mtok: number | null;
    cached_input_per_mtok: number | null;
    estimated: number;
}
export interface HarnessState {
    machine: string;
    ts: string;
    harness: string;
    planType: string | null;
    usedPercent: number | null;
    windowMinutes: number | null;
    resetsAt: string | null;
}
export interface Status {
    events: number;
    sessions: number;
    projects: number;
    unassigned: number;
    lastEvent: string | null;
    classifier: {
        enabled: boolean;
        model: string;
    };
    harnessState: HarnessState[];
    version: string;
    machineName: string;
}
export interface ConfigView {
    machineName: string;
    classifier: {
        enabled: boolean;
        provider: "anthropic" | "openrouter" | null;
        model: string;
        minConfidence: number;
        allowLlm: boolean;
        apiKeySet: boolean;
    };
    sources: {
        claudeCode: boolean;
        codex: boolean;
        opencode: boolean;
        openclaw: boolean;
        antigravity?: boolean;
    };
    launch: {
        claudeModel: string | null;
        codexModel: string | null;
    };
    hub: {
        port: number;
        tailscale: boolean;
        passwordSet: boolean;
    };
}
export interface LaunchRow {
    copy_state?: string | null;
    tmux_pane_id?: string | null;
    id: number;
    machine: string;
    harness: string;
    cwd: string | null;
    prompt: string;
    status: "pending" | "claimed" | "launched" | "failed";
    tmux_target: string | null;
    error: string | null;
}
export interface RuntimeEvent {
    sequence: number;
    machine: string;
    event_id: string;
    occurred_at: string;
    received_at: string;
    pane_id: string | null;
    session_uuid: string | null;
    launch_id: number | null;
    outcome: string;
    message_id: number | null;
}
export interface WakeRequest {
    id: number;
    from_handle: string;
    to_handle: string;
    from_name: string | null;
    to_name: string | null;
    machine: string;
    message_id: number;
    status: string;
    reason: string;
    pane_id: string | null;
    wake_id: string | null;
    created_at: string;
    updated_at: string;
}
export interface HeartbeatSettings {
    enabled: boolean;
    idle_minutes: number;
    urgent_minutes: number;
}
export interface HeartbeatWake {
    machine: string;
    wake_id: string;
    pane_id: string;
    session_uuid: string;
    display_name: string | null;
    harness: string;
    urgency: "ordinary" | "urgent";
    started_at: string;
    submitted_at: string | null;
    ended_at: string | null;
    status: string;
    usage: null | {
        records: number;
        models: string;
        fresh_input: number;
        cached_input: number;
        cache_write: number;
        output: number;
        reasoning: number;
        cost_usd: number;
    };
}
export interface RuntimeMachine {
    machine: string;
    updated_at: string;
    panes: {
        id: string;
        target: string;
        session: string;
        window: string;
        name: string;
        dead: boolean;
        harness: string;
        session_uuid: string;
        launch_id: number;
        managed?: boolean;
        heartbeat: boolean;
        state: string;
    }[];
}
export interface Todo {
    id: number;
    project_id: number;
    project: string;
    text: string;
    status: "open" | "dispatched" | "done";
    group_id: number | null;
    group_title: string | null;
    launch_id: number | null;
    launch_status: string | null;
    launch_tmux: string | null;
    launch_machine: string | null;
    created_at: string;
}
export interface Loop {
    id: number;
    name: string;
    machine: string;
    harness: string;
    cwd: string | null;
    model: string | null;
    prompt: string;
    schedule_kind: "interval" | "daily" | "once";
    schedule_value: string;
    enabled: number;
    next_run_at: string | null;
    last_run_at: string | null;
    launch_status: string | null;
    launch_tmux: string | null;
    launch_error: string | null;
}
export interface PeekItem {
    ts: string;
    role: "user" | "assistant" | "tool";
    text: string;
}
export interface Peek {
    source: "tail" | "prompts";
    last_at: string | null;
    items: PeekItem[];
}
export interface KnowledgeSummary {
    path: string;
    title: string;
    section: string;
    version: string;
    excerpt: string;
    owner_handle: string | null;
    owner_name: string | null;
    space: string;
    relative_path: string;
    ownership_notice: string;
    updated_at?: string | null;
    author?: string | null;
    author_handle?: string | null;
}
export interface KnowledgeChange {
    revision: string;
    updated_at: string;
    author: string;
    author_handle: string | null;
    author_name: string;
    summary: string;
    path: string;
    change: "added" | "modified" | "deleted";
    title: string;
    excerpt: string;
    owner_handle: string | null;
    owner_name: string | null;
    space: string;
    relative_path: string;
}
export interface KnowledgeSpace {
    id: string;
    name: string;
    owner_handle: string | null;
    pages: number;
    home_path: string | null;
}
export interface KnowledgeRevision {
    revision: string;
    updated_at: string;
    author: string;
    summary: string;
}
export interface KnowledgePage extends Omit<KnowledgeSummary, "updated_at" | "author" | "author_handle">, KnowledgeRevision {
    body: string;
}
export interface ResidentStatus {
    profile: {
        id: string;
        name: string;
        handle: string;
        machine: string;
        harness: "codex" | "claude-code" | "antigravity";
        model: string | null;
        cwd: string;
        enabled: boolean;
        telegram_enabled: boolean;
        session_uuid: string | null;
        last_error: string | null;
        runtime_wake_uncertain: boolean;
        telegram_configured: boolean;
        telegram_username: string | null;
    };
    pending_requests: number;
    outbox: {
        pending: number;
        sending: number;
        sent: number;
        failed: number;
        uncertain: number;
    };
    history: Array<{
        id: number;
        from_handle: string;
        body: string;
        ts: string;
        source?: string;
    }>;
    deliveries: Array<{
        id: number;
        status: string;
        error: string | null;
        created_at: string;
        saved_reply_available?: boolean;
    }>;
}
export interface ResidentSavedReply {
    reply: {
        id: number;
        request_id: number;
    };
    parts: Array<{
        id: number;
        part_index: number;
        kind: "text" | "file";
        body: string | null;
        status: string;
        created_at: string;
    }>;
    delivery_confirmed: false;
    retry_performed: false;
}
export interface AgentFileNotice {
    id: number;
    from: string;
    ledger_message_id: number;
    body: string;
    created_at: string;
    files: Array<{
        position: number;
        name: string;
        type: string;
        size: number;
        width: number | null;
        height: number | null;
        image: boolean;
        url: string;
    }>;
}
export class ApiError extends Error {
    constructor(message: string, public status: number) { super(message); }
}
async function j<T>(url: string, init?: RequestInit): Promise<T> {
    const read = !init?.method || init.method === "GET";
    const early = read ? takeEarly(url) : null;
    const r = early ? await early.catch(() => fetch(url, init)) : await fetch(url, init);
    if (!r.ok) {
        const body = await r.text();
        let message = body;
        try {
            message = JSON.parse(body).error || body;
        }
        catch { }
        throw new ApiError(message, r.status);
    }
    if (!r.headers.get("content-type")?.includes("application/json"))
        throw new Error("The server returned a page instead of data. Refresh and try again.");
    const text = await r.text();
    const data = JSON.parse(text);
    if (read)
        rememberResponse(url, r.headers, text);
    return data as T;
}
const rawUpload = (route: string, file: File, csrf: string | null) => j<{
    ok: true;
    id: string;
    name: string;
    type: string;
    size: number;
}>(`${route}?${new URLSearchParams({ name: file.name, ...(file.type ? { type: file.type } : {}) })}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: file });
export const knowledgePagesUrl = (params: Record<string, string> = {}) => `/api/v1/ledger/knowledge/pages?${new URLSearchParams(params)}`;
export const knowledgeActivityUrl = (params: Record<string, string> = {}) => `/api/v1/ledger/knowledge/activity?${new URLSearchParams(params)}`;
export const conversationUrl = (params: Record<string, string> = {}) => `/api/v1/ledger/messages?${new URLSearchParams({ ...params, context: "1" })}`;
export const api = {
    agentFiles: (peer: string, signal?: AbortSignal) => j<{
        notifications: AgentFileNotice[];
    }>(`/api/v1/ledger/agent-files?peer=${encodeURIComponent(peer)}`, { signal }),
    residentChat: (signal?: AbortSignal) => j<unknown>("/api/v1/ledger/resident/chat", { signal }).then(parseResidentChat),
    chatUploadAccess: () => j<{
        csrf_token: string | null;
    }>("/api/v1/ledger/chat/uploads", { credentials: "same-origin" }),
    ownerGuests: (signal?: AbortSignal) => j<{
        guests: OwnerGuest[];
    }>("/api/v1/ledger/owner-guests", { credentials: "same-origin", signal }),
    chatUpload: (file: File, csrf: string | null) => rawUpload("/api/v1/ledger/chat/uploads", file, csrf),
    residentUpload: (file: File, csrf: string | null) => rawUpload("/api/v1/ledger/resident/uploads", file, csrf),
    chatReads: () => j<{
        reads: Record<string, number>;
        csrf_token: string | null;
    }>("/api/v1/ledger/chat-reads", { credentials: "same-origin", cache: "no-store" }),
    setChatReads: (reads: Record<string, number>, csrf: string | null) => j<{
        reads: Record<string, number>;
        moved: number;
        csrf_token: string | null;
    }>("/api/v1/ledger/chat-reads", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify({ reads }) }),
    agentPins: () => j<{
        pins: string[];
        notes?: Record<string, string>;
        pinned_by?: Record<string, string>;
        csrf_token: string | null;
    }>("/api/v1/ledger/agent-pins", { credentials: "same-origin" }),
    setAgentNote: (handle: string, note: string, csrf: string | null) => j<{
        notes: Record<string, string>;
        csrf_token: string | null;
    }>("/api/v1/ledger/agent-pins/notes", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify({ handle, note }) }),
    ownerWakes: (handle: string) => j<{
        wakes: OwnerWake[];
    }>(`/api/v1/ledger/agents/${encodeURIComponent(handle)}/owner-wakes`, { credentials: "same-origin", cache: "no-store" }),
    switchMenu: (handle: string) => j<SwitchMenu>(`/api/v1/ledger/agents/switch-model?handle=${encodeURIComponent(handle)}`, { cache: "no-store" }),
    switchModel: (body: {
        session_id: string;
        expected_handle: string;
        harness: string;
        model: string;
        reasoning_effort: string;
    }, csrf: string | null) => j<{
        switch: ModelSwitch;
    }>("/api/v1/ledger/agents/switch-model", { method: "POST", headers: {
            "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {})
        }, body: JSON.stringify(body) }),
    agentNudge: (handle: string) => j<{
        nudge: AgentNudge | null;
        csrf_token: string | null;
    }>(`/api/v1/ledger/agents/${encodeURIComponent(handle)}/nudge`, { credentials: "same-origin", cache: "no-store" }),
    nudgeAgent: (handle: string, csrf: string | null, trusted: boolean) => j<{
        ok: true;
        nudge: AgentNudge;
        pane_state: string;
    }>(`/api/v1/ledger/agents/${encodeURIComponent(handle)}/nudge`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify({ trusted }) }),
    setAgentPins: (pins: string[], csrf: string | null) => j<{
        pins: string[];
        csrf_token: string | null;
    }>("/api/v1/ledger/agent-pins", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify({ pins }) }),
    speechSettings: () => j<SpeechSettings>("/api/v1/ledger/resident/speech/settings", { credentials: "same-origin" }),
    setSpeechVoice: (voice_id: string | null, csrf: string | null) => j<SpeechSettings>("/api/v1/ledger/resident/speech/settings", { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify({ voice_id }) }),
    speechVoices: () => j<{
        voices: {
            id: string;
            name: string;
            category: string | null;
        }[];
        truncated: boolean;
    }>("/api/v1/ledger/resident/speech/voices", { credentials: "same-origin" }),
    dictationAccess: () => j<{
        csrf_token?: string | null;
        dictation?: {
            available: boolean;
            reason: string | null;
        };
    }>("/api/v1/ledger/resident/chat?limit=1", { credentials: "same-origin" }),
    dictationTicket: (csrf: string | null) => j<import("./dictation").DictationTicket>("/api/v1/ledger/resident/dictation/token", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: "{}" }),
    residentStatus: (signal?: AbortSignal) => j<ResidentStatus>("/api/v1/ledger/resident", { signal, cache: "no-store" }),
    residentSavedReply: (id: number) => j<ResidentSavedReply>(`/api/v1/ledger/resident/outbox/${id}/saved-reply`),
    residentSetEnabled: (enabled: boolean) => j("/api/v1/ledger/resident", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) }),
    residentSendRequest: (body: string, request_id: string) => j<{
        ok: boolean;
        request: {
            id: number;
        };
        created: boolean;
    }>("/api/v1/ledger/resident/requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body, request_id }) }),
    residentRetryDelivery: (id: number) => j(`/api/v1/ledger/resident/outbox/${id}/retry`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) }),
    residentRetryRuntime: () => j("/api/v1/ledger/resident/runtime/retry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) }),
    revive: (session_id: string, prompt: string, no_prompt: boolean, force = false) => j<{
        ok: boolean;
        id: number;
    }>("/api/v1/ledger/revive", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id, prompt, no_prompt, force }) }),
    runtime: () => j<RuntimeMachine[]>("/api/v1/ledger/runtime"),
    runtimeEvents: () => j<RuntimeEvent[]>("/api/v1/ledger/runtime/events?limit=50"),
    wakeRequests: () => j<WakeRequest[]>("/api/v1/ledger/wake-requests?limit=20"),
    runtimeWakes: () => j<HeartbeatWake[]>("/api/v1/ledger/runtime/wakes?limit=30"),
    runtimeSettings: () => j<HeartbeatSettings>("/api/v1/ledger/runtime/settings"),
    saveRuntimeSettings: (body: HeartbeatSettings) => j("/api/v1/ledger/runtime/settings", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    accessTokens: () => j<AccessToken[]>("/api/v1/access-tokens"),
    createAccessToken: (body: NewAccessToken) => j<AccessToken & {
        token: string;
    }>("/api/v1/access-tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    revokeAccessToken: (id: number) => j(`/api/v1/access-tokens/${id}`, { method: "DELETE" }),
    setAccessTokenScopes: (id: number, scopes: GuestScope[]) => j<AccessToken>(`/api/v1/access-tokens/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ scopes }) }),
    knowledgePages: (params: Record<string, string> = {}) => j<{
        revision: string;
        total: number;
        more: boolean;
        sections: string[];
        pages: KnowledgeSummary[];
    }>(knowledgePagesUrl(params)),
    knowledgeSpaces: () => j<KnowledgeSpace[]>("/api/v1/ledger/knowledge/spaces"),
    knowledgePage: (name: string, revision?: string) => j<KnowledgePage>(`/api/v1/ledger/knowledge/page?${new URLSearchParams({ path: name, ...(revision ? { revision } : {}) })}`),
    knowledgeActivity: (params: Record<string, string> = {}) => j<{
        revision: string;
        total: number;
        truncated: boolean;
        more: boolean;
        entries: KnowledgeChange[];
    }>(knowledgeActivityUrl(params)),
    knowledgeChange: (name: string, revision: string) => j<{
        path: string;
        revision: string;
        diff: string;
        truncated: boolean;
    }>(`/api/v1/ledger/knowledge/change?${new URLSearchParams({ path: name, revision })}`),
    knowledgeBacklinks: (name: string) => j<{
        path: string;
        revision: string;
        pages: Array<{
            path: string;
            title: string;
            owner_handle: string | null;
            owner_name: string | null;
            space: string;
            relative_path: string;
        }>;
    }>(`/api/v1/ledger/knowledge/backlinks?${new URLSearchParams({ path: name })}`),
    knowledgeHistory: (name: string, offset = 0) => j<{
        revisions: KnowledgeRevision[];
        more: boolean;
    }>(`/api/v1/ledger/knowledge/history?${new URLSearchParams({ path: name, offset: String(offset) })}`),
    saveKnowledge: (body: {
        path: string;
        body: string;
        base_version: string | null;
        summary: string;
    }) => j<KnowledgePage>("/api/v1/ledger/knowledge/page", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    overview: (from: string, to: string) => j<Overview>(`/api/v1/overview?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    stats: (range: string, tz: number, signal?: AbortSignal) => j<unknown>(`/api/v1/stats?${range}&tz=${tz}`, { signal }).then(parseStatsReport),
    statsPreview: (range: string, tz: number, signal?: AbortSignal, opening = false) => j<unknown>(`/api/v1/stats?${range}&tz=${tz}&preview=1${opening ? "&refresh=1" : ""}`, { signal, cache: "no-store" }).then(value => {
        if (value && typeof value === "object" && (value as {
            pending?: unknown;
        }).pending === true)
            return undefined;
        return { ...parseStatsReport(value), validated_at: new Date(Date.now()).toISOString() };
    }),
    leadMetrics: (days: number, signal?: AbortSignal) => j<unknown>(`/api/v1/stats/leads?days=${days}`, { signal }).then(parseLeadMetrics),
    projects: () => j<Project[]>("/api/v1/projects"),
    createProject: (name: string, description = "") => j<{
        id: number;
    }>("/api/v1/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, description }),
    }),
    patchProject: (id: number, body: Partial<Pick<Project, "name" | "description"> & {
        archived: boolean;
        hidden: boolean;
        ignored: boolean;
    }>) => j(`/api/v1/projects/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    mergeProject: (id: number, into: number) => j(`/api/v1/projects/${id}/merge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ into }) }),
    breakdown: (id: number) => j<Breakdown>(`/api/v1/projects/${id}/breakdown`),
    sessionPrompts: (id: string) => j<Array<{
        ts: string;
        text: string;
    }>>(`/api/v1/sessions/${encodeURIComponent(id)}/prompts`),
    peek: (id: string) => j<Peek>(`/api/v1/sessions/${encodeURIComponent(id)}/peek`),
    launch: (machine: string, harness: string, cwd: string, prompt: string, model?: string, no_prompt = false, name?: string, reasoning_effort?: string, incognito = false) => j<{
        ok: boolean;
        id: number;
        agent_name?: string;
        handle?: string;
    }>("/api/v1/ledger/launches", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machine, harness, cwd: cwd || undefined, prompt, model: model || undefined, no_prompt, name, reasoning_effort, incognito }),
    }),
    endIncognito: (handle: string) => j<{
        ok: boolean;
        stopped: boolean;
    }>(`/api/v1/ledger/incognito/${encodeURIComponent(handle)}/end`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    launchStatus: (id: number) => j<LaunchRow>(`/api/v1/ledger/launches/${id}`),
    duplicateSession: (body: {
        session_id: string;
        machine: string;
        cwd: string;
        name: string;
        no_prompt: boolean;
        prompt: string;
        request_id: string;
    }) => j<{
        ok: boolean;
        id: number;
        agent_name?: string;
    }>("/api/v1/ledger/session-copies", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    kill: (sessionUuid: string, session_id?: string, machine?: string) => j<{
        ok: boolean;
        id: number;
    }>("/api/v1/ledger/kills", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_uuid: sessionUuid, session_id, machine }),
    }),
    killStatus: (id: number) => j<{
        status: string;
        error: string | null;
    }>(`/api/v1/ledger/kills/${id}`),
    loops: () => j<Loop[]>("/api/v1/loops"),
    addLoop: (body: Record<string, unknown>) => j<{
        id: number;
        next_run_at: string;
    }>("/api/v1/loops", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }),
    patchLoop: (id: number, body: {
        enabled: boolean;
    }) => j(`/api/v1/loops/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    deleteLoop: (id: number) => j(`/api/v1/loops/${id}`, { method: "DELETE" }),
    runLoop: (id: number) => j(`/api/v1/loops/${id}/run`, { method: "POST" }),
    todos: () => j<{
        todos: Todo[];
        project_cwds: Record<string, string>;
    }>("/api/v1/todos"),
    addTodo: (projectId: number, text: string) => j<{
        id: number;
    }>("/api/v1/todos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project_id: projectId, text }),
    }),
    patchTodo: (id: number, body: {
        status?: "open" | "done";
        text?: string;
    }) => j(`/api/v1/todos/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    deleteTodo: (id: number) => j(`/api/v1/todos/${id}`, { method: "DELETE" }),
    groupTodos: (projectId: number) => j<{
        groups: Array<{
            id: number;
            title: string;
        }>;
    }>("/api/v1/todos/group", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project_id: projectId }),
    }),
    dispatchTodos: (groupId: number, machine: string, harness: string, cwd: string) => j<{
        launch_id: number;
    }>("/api/v1/todos/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ group_id: groupId, machine, harness, cwd: cwd || undefined }),
    }),
    summarize: (id: string, regenerate = false) => j<{
        summary: string;
        cached?: boolean;
    }>(`/api/v1/sessions/${encodeURIComponent(id)}/summary${regenerate ? "?regenerate=1" : ""}`, { method: "POST" }),
    dismissTag: (sessionId: string, projectId: number) => j(`/api/v1/sessions/${encodeURIComponent(sessionId)}/tags/${projectId}`, { method: "DELETE" }),
    audit: (projectId?: number, limit?: number) => j<{
        considered: number;
        segmented: number;
        created: number;
    }>("/api/v1/classify/audit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project_id: projectId, limit }),
    }),
    sessions: (params: Record<string, string>) => j<Session[]>(`/api/v1/sessions?${new URLSearchParams(params)}`),
    assign: (id: string, projectId: number, makeRule?: "git_remote" | "cwd_prefix") => j(`/api/v1/sessions/${encodeURIComponent(id)}/assign`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project_id: projectId, make_rule: makeRule }),
    }),
    classify: () => j<{
        considered: number;
        assigned: number;
        segmented: number;
        created: number;
    }>("/api/v1/classify/run", { method: "POST" }),
    pricing: () => j<PricingRow[]>("/api/v1/pricing"),
    patchPricing: (row: PricingRow) => j("/api/v1/pricing", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(row) }),
    unmatched: () => j<Array<{
        model: string;
        n: number;
        output_tokens: number;
    }>>("/api/v1/pricing/unmatched"),
    machines: () => j<Machine[]>("/api/v1/machines"),
    services: () => j<Service[]>("/api/v1/ledger/services"),
    registerService: (body: {
        machine: string;
        name: string;
        description: string;
        port?: number;
        url?: string;
    }) => j<{
        id: number;
        href: string | null;
    }>("/api/v1/ledger/services", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }),
    deleteService: (id: number) => j(`/api/v1/ledger/services/${id}`, { method: "DELETE" }),
    mintToken: (name: string) => j<{
        name: string;
        token: string;
    }>("/api/v1/machines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
    }),
    status: () => j<Status>("/api/v1/status"),
    config: () => j<ConfigView>("/api/v1/config"),
    patchConfig: (body: unknown) => j<{
        ok: boolean;
    }>("/api/v1/config", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }),
    backupNow: () => j<{
        ok: boolean;
        dest: string;
    }>("/api/v1/backup", { method: "POST" }),
    ignoredFolders: () => j<IgnoredFolder[]>("/api/v1/ignored-folders"),
    ignoreFolder: (machine: string, path: string) => j<{
        removed_sessions: number;
    }>("/api/v1/ignored-folders", { method: "POST", body: JSON.stringify({ machine, path }) }),
    unignoreFolder: (id: number) => j(`/api/v1/ignored-folders/${id}`, { method: "DELETE" }),
    authStatus: (signal?: AbortSignal) => j<{
        usersExist: boolean;
        authenticated: boolean;
        username: string | null;
        setupManaged?: boolean;
    }>("/api/v1/auth/status", { signal }),
    register: (username: string, password: string, setupCode: string) => j("/api/v1/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password, setupCode }) }),
    login: (username: string, password: string) => j("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password }) }),
    logout: () => j("/api/v1/auth/logout", { method: "POST" }),
    changePassword: (current: string, next: string) => j("/api/v1/auth/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current, next }) }),
    rules: () => j<Rule[]>("/api/v1/rules"),
    addRule: (kind: string, pattern: string, projectId: number, machineId?: number) => j("/api/v1/rules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, pattern, project_id: projectId, machine_id: machineId ?? null, priority: machineId ? 20 : 5 }),
    }),
    deleteRule: (id: number) => j(`/api/v1/rules/${id}`, { method: "DELETE" }),
    channelReference: (channel: string) => j<{
        path: string | null;
    }>(`/api/v1/ledger/reference?${new URLSearchParams({ channel })}`),
    linkReference: (channel: string, path: string | null) => j<{
        path: string | null;
    }>('/api/v1/ledger/reference', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel, path }) }),
    threadSubscription: (id: number) => j<{
        state: string;
    }>(`/api/v1/ledger/threads/${id}/subscription`),
    followThread: (id: number, state: string) => j<{
        state: string;
    }>(`/api/v1/ledger/threads/${id}/subscription`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state }) }),
    react: (id: number, emoji: string, active: boolean) => j<{
        reactions: NonNullable<LedgerMessage['reactions']>;
    }>(`/api/v1/ledger/messages/${id}/reactions`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ emoji, active }) }),
    catchUp: (params: Record<string, string>) => j<{
        threads: CatchUpThread[];
        more: boolean;
    }>(`/api/v1/ledger/catch-up?${new URLSearchParams(params)}`),
    ledgerAgents: async (fresh = false, everyone = false) => {
        if (fresh === true) {
            forget(AGENTS_READ);
            forget(AGENTS_ALL);
        }
        const all = readShared(AGENTS_ALL, () => j<LedgerAgent[]>("/api/v1/ledger/agents?all=1"), AGENTS_ALL_MS);
        const waitForAll = fresh === true || everyone === true || lastKnown<LedgerAgent[]>(AGENTS_ALL) !== undefined;
        if (!waitForAll)
            all.then(() => window.dispatchEvent(new Event(DIRECTORY_COMPLETE)), () => undefined);
        const current = await readShared(AGENTS_READ, () => j<LedgerAgent[]>("/api/v1/ledger/agents"), AGENTS_SHARE_MS);
        const rest = waitForAll ? await all.catch(() => lastKnown<LedgerAgent[]>(AGENTS_ALL)) : lastKnown<LedgerAgent[]>(AGENTS_ALL);
        return mergeDirectory(current, rest);
    },
    mapAgents: () => j<LedgerAgent[]>("/api/v1/ledger/agents?view=map"),
    fleet: () => j<{
        hierarchy?: unknown;
    }>("/api/v1/ledger/fleet"),
    agentNetwork: (hours: number) => j<AgentNetwork>(`/api/v1/ledger/network?hours=${hours}`),
    ledgerUnregister: (handle: string) => { forget(AGENTS_ALL); return j(`/api/v1/ledger/agents/${encodeURIComponent(handle)}`, { method: "DELETE" }); },
    ledgerMessages: (params: Record<string, string> = {}) => j<LedgerMessage[]>(`/api/v1/ledger/messages?${new URLSearchParams(params)}`),
    ledgerConversation: (params: Record<string, string> = {}) => j<{
        messages: LedgerMessage[];
        context: LedgerMessage[];
    }>(conversationUrl(params)),
    ledgerMessage: (id: number) => j<{
        message: LedgerMessage;
        parent: LedgerMessage | null;
        replies: LedgerMessage[];
    }>(`/api/v1/ledger/messages/${id}`),
    ledgerStatuses: () => j<LedgerMessage[]>("/api/v1/ledger/statuses"),
    ledgerChannels: () => j<LedgerChannel[]>("/api/v1/ledger/channels"),
    ledgerDirectConversations: () => j<LedgerDirectConversation[]>("/api/v1/ledger/conversations"),
    ledgerCreateChannel: (name: string, description: string) => j<{
        address: string;
    }>("/api/v1/ledger/channels", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, description, from: "human" }),
    }),
    ledgerSend: (body: {
        from: string;
        to: string;
        kind: string;
        body: string;
        reply_to?: number;
        topic?: string;
        priority?: string;
        mentions?: string[];
        expected_session_uuid?: string;
        client_request_id?: string;
        attachments?: string[];
        input?: InputSummary;
        dictation?: DictationEvidence;
    }, csrf?: string | null) => j("/api/v1/ledger/messages", { method: "POST", headers: { "content-type": "application/json", ...(csrf ? { "x-earmark-csrf": csrf } : {}) }, body: JSON.stringify(body) }),
};
export interface Rule {
    id: number;
    kind: string;
    pattern: string;
    priority: number;
    project_id: number;
    project: string;
    machine_id: number | null;
    machine: string | null;
}
export interface OwnerWake {
    message_id: number;
    status: string;
    reason: string;
    created_at: string;
    updated_at: string;
    attempted_at: string | null;
    read: boolean;
}
export interface AgentNudge {
    id: number;
    status: string;
    reason: string;
    created_at: string;
    updated_at: string;
}
export interface LedgerAgent {
    incognito?: boolean;
    parent_handle?: string | null;
    parent_kind?: "owner" | "agent" | "session" | "machine" | "resident" | null;
    running?: boolean;
    runtime_seen_at?: string | null;
    runtime_state?: string | null;
    can_revive?: number;
    can_force_revive?: number;
    external?: number;
    avatar_url?: string | null;
    last_message_id?: number;
    last_message_at?: string | null;
    has_open_obligation?: boolean;
    owner_run?: {
        note: string;
        owner_message_id: number;
        marked_at: string;
    } | null;
    project?: string | null;
    display_name?: string | null;
    bio?: string | null;
    description?: string | null;
    handle: string;
    machine: string | null;
    harness: string | null;
    session_uuid: string | null;
    purpose: string | null;
    launch_name?: string | null;
    registered_at: string;
    last_seen: string | null;
    session_id: string | null;
    session_harness?: string | null;
    model?: string | null;
    model_source?: "session" | "launch" | null;
    effort?: string | null;
    effort_source?: "launch" | null;
    tmux_target?: string | null;
    title: string | null;
    cwd: string | null;
    last_at: string | null;
    active: number | null;
}
export interface OwnerGuest {
    handle: string;
    display_name: string;
    avatar?: string | null;
}
export interface AgentNetwork {
    generated_at: string;
    since: string;
    hours: number;
    truncated: boolean;
    message_count: number;
    nodes: {
        handle: string;
        sent: number;
        received: number;
        last_message_at: string | null;
    }[];
    links: {
        source: string;
        target: string;
        count: number;
        dm: number;
        reply: number;
        mention: number;
        last_at: string;
        last_message_id: number;
        last_from: string;
        last_to: string;
    }[];
    events: {
        id: number;
        from: string;
        to: string;
        kind: "dm" | "reply" | "mention";
        ts: string;
    }[];
}
export interface LedgerDirectConversation {
    participants: [
        string,
        string
    ];
    last_message_id: number;
    last_message_at: string;
    message_count: number;
    preview: string;
}
export interface LedgerChannel {
    last_message_id?: number;
    last_message_at?: string | null;
    created_at?: string;
    address: string;
    name: string;
    description: string | null;
    type: "general" | "project" | "machine" | "channel";
    members?: number;
}
export type ResidentChatReceipt = "sent" | "delivered" | "seen" | "answered" | "closed" | "replaced";
export interface ResidentChatAttachment {
    index: number;
    name: string;
    type: string;
    size: number | null;
    image: boolean;
    video?: boolean;
    url: string | null;
    error?: string;
}
export interface ResidentChat {
    handle: string;
    reply_files?: Array<{
        message_id: number;
        attachments: ResidentChatAttachment[];
    }>;
    csrf_token?: string | null;
    dictation?: {
        available: boolean;
        reason: string | null;
    };
    speech?: {
        available: boolean;
        reason: string | null;
    };
    state: {
        kind: "paused" | "offline" | "working" | "queued" | "waiting" | "idle" | "unknown";
        label: string;
        detail: string | null;
        pending: number;
        checked_at: string | null;
    };
    messages: Array<{
        ledger_message_id: number;
        request_id: number;
        source: "earmark" | "telegram";
        receipt: ResidentChatReceipt;
        seen_at: string | null;
        answered_at: string | null;
        reply_ids: number[];
        attachments: ResidentChatAttachment[];
        reply_files?: Array<{
            message_id: number;
            attachments: ResidentChatAttachment[];
        }>;
        relay?: {
            for_you: number;
            asker: string;
            asker_name: string;
            answer: string;
        };
    }>;
}
export interface LedgerMessage {
    owner_attachments?: Array<{
        id: string;
        name: string;
        type: string;
        size: number;
        sha256: string;
        image: boolean;
        url: string;
    }>;
    guest_files?: Array<{
        id: string;
        name: string;
        type: string;
        size: number;
        sha256: string;
        image: boolean;
        url: string;
    }>;
    root_id?: number;
    mentions?: string[];
    reactions?: {
        handle: string;
        emoji: string;
        display_name: string;
    }[];
    agent_project?: string | null;
    agent_external?: number;
    agent_purpose?: string | null;
    agent_bio?: string | null;
    agent_description?: string | null;
    display_name?: string;
    topic?: string;
    priority?: string;
    attention?: number;
    project?: string | null;
    project_id?: number | null;
    reply_count?: number;
    owner_input?: {
        possibly_automated: boolean;
        reasons: string[];
        device: string | null;
    };
    for_you_relay?: number;
    dictation?: MessageDictation | null;
    id: number;
    from_handle: string;
    to_addr: string;
    kind: string;
    reply_to: number | null;
    body: string;
    ts: string;
}
export const fmtUsd = (v: number): string => v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : v >= 100 ? `$${v.toFixed(0)}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(2)}`;
export const fmtWhen = (iso: string | null): string => {
    if (!iso)
        return "—";
    const d = new Date(iso);
    const days = (Date.now() - d.getTime()) / 86400000;
    if (days < 1)
        return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    if (days < 7)
        return d.toLocaleDateString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};
export const shortFolder = (cwd: string | null): string => {
    if (!cwd)
        return "—";
    return cwd.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
};
export const fmtTok = (v: number): string => v >= 1e9 ? `${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : String(v);
export const isActive = (lastAt: string | null): boolean => !!lastAt && Date.now() - new Date(lastAt).getTime() < 10 * 60000;
export interface CatchUpThread {
    root: LedgerMessage;
    latest: LedgerMessage;
    questions: LedgerMessage[];
    replies: number;
    unread: number;
    state: string;
    mentioned: boolean;
}
export interface SpeechSettings {
    available: boolean;
    reason: string | null;
    voice_id: string;
    source: "setting" | "call" | "default";
    default_voice_id: string;
    model: string;
    provider?: string;
    fallback_available?: boolean;
    csrf_token: string | null;
}
export interface ModelSwitch {
    id: number;
    session_id: string;
    successor: string | null;
    phase: string;
    status: string;
    target_harness: string;
    model: string;
    reasoning_effort: string | null;
    reason: string | null;
    updated_at: string;
}
export interface SwitchMenu {
    csrf_token: string | null;
    latest: ModelSwitch | null;
    models: {
        harness: string;
        label: string;
        model: string;
        efforts: string[];
    }[];
}
