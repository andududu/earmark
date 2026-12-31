import { knownRejection, ownerRequest } from './settingsApi';
const LEDGER = '/api/v1/ledger/';
const read = <T,>(path: string, base = LEDGER, signal?: AbortSignal) => ownerRequest<T>(path, 'GET', undefined, undefined, base, signal);
const write = <T,>(path: string, method: string, body: unknown, csrf: string, base = LEDGER) => ownerRequest<T>(path, method, body ?? {}, csrf, base);
export const DEVICES_KEY = 'ops:devices';
export const unavailable = (e: unknown) => knownRejection(e)?.status === 404;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
export type TaskStatus = 'pending' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'lost' | 'expired' | 'refused' | 'skipped';
export type TaskKind = 'check' | 'update' | 'restart' | 'job';
export interface DeviceTask {
    id: number;
    machine: string;
    kind: TaskKind;
    job_id: string | null;
    requested_by: string;
    status: TaskStatus;
    created_at: string;
    claimed_at: string | null;
    finished_at: string | null;
    result: unknown;
    error: string | null;
}
export interface Drift {
    state: 'current' | 'restart_required' | 'behind' | 'ahead' | 'diverged' | 'unknown';
    supported: string;
    running: string | null;
    checkout: string | null;
    branch: string | null;
    local_changes: number | null;
    update_available: boolean;
    restart_available: boolean;
    reason: string;
}
export interface CheckSummary {
    id: number;
    status: TaskStatus;
    finished_at: string | null;
    failed: number | null;
    warned: number | null;
    problems: {
        section: string;
        state: string;
        text: string;
    }[];
    error: string | null;
}
export interface HarnessFallback {
    machine: string;
    enabled: boolean;
    active: boolean;
    since: string | null;
    until: string | null;
    reason: string;
    set_by: string | null;
}
export interface HarnessSpec {
    harness: "claude-code" | "codex";
    model: string;
    effort: string;
}
export interface DeviceHealth {
    machine: string;
    online: boolean;
    last_seen: string | null;
    hub: boolean;
    drift: Drift;
    check: CheckSummary | null;
    last_update: DeviceTask | null;
    open: {
        id: number;
        kind: TaskKind;
        status: TaskStatus;
        created_at: string;
    }[];
    harness_fallback?: HarnessFallback;
    jobs?: {
        enabled: boolean;
        killed: boolean;
        reported_at?: string;
    } | null;
}
export type Schedule = {
    kind: 'interval';
    seconds: number;
    anchor?: string;
} | {
    kind: 'daily';
    timeZone: string;
    hour: number;
    minute: number;
} | {
    kind: 'once';
    at: string;
};
export interface AgentSpec {
    fallback?: HarnessSpec | null;
    mode?: 'fresh' | 'resume';
    harness?: string;
    model?: string | null;
    effort?: string | null;
    cwd?: string | null;
    prompt?: string;
    system_prompt?: string | null;
    agent_name?: string | null;
    report_to?: string | null;
    notify_siteowner?: boolean;
}
export interface DeviceJob {
    id: string;
    name: string;
    machine: string;
    description: string;
    kind?: 'command' | 'agent';
    argv?: string[];
    agent?: AgentSpec | null;
    harness_fallback?: HarnessFallback | null;
    agent_session?: {
        session_uuid: string;
        session_id: string | null;
    } | null;
    cwd: string | null;
    schedule: Schedule;
    timeout_s: number;
    enabled: boolean;
    notify: string | null;
    owner: string;
    revision: number;
    updated_at: string;
    skipped_runs: number;
    catch_up?: 'skip' | 'once';
    runs: {
        last: DeviceTask | null;
        consecutive_failures: number;
        next_slot: string | null;
    };
}
export interface DoctorRun {
    id: number | string;
    kind: string;
    started_at: string;
    finished_at: string | null;
    status: string;
    reason: string | null;
    notice_status: string | null;
    steps?: number;
    usd?: number;
}
export interface DoctorStatus {
    enabled: boolean;
    model?: string;
    key_configured: boolean;
    month: string;
    month_spend_usd: number;
    month_doctor_usd?: number;
    month_diagnosis_usd?: number;
    month_cap_usd: number;
    run_usd?: number;
    runs: DoctorRun[];
}
export type JobInput = Partial<Omit<DeviceJob, 'id' | 'runs' | 'skipped_runs' | 'revision' | 'owner' | 'updated_at'>> & {
    revision?: number;
};
export const opsApi = {
    devices: (signal?: AbortSignal) => read<{
        supported_version: string;
        devices: DeviceHealth[];
        csrf_token?: string | null;
    }>('devices', LEDGER, signal),
    setHarnessFallback: (machine: string, change: {
        enabled: boolean;
        until?: string | null;
        reason?: string;
    }, csrf: string) => write<{
        fallback: HarnessFallback;
    }>(`devices/${encodeURIComponent(machine)}/harness-fallback`, 'PUT', change, csrf),
    deviceTask: (machine: string, kind: 'check' | 'update' | 'restart', csrf: string) => write<{
        task: DeviceTask;
        created: boolean;
    }>(`devices/${encodeURIComponent(machine)}/tasks`, 'POST', { kind }, csrf),
    tasks: (query: {
        machine?: string;
        kind?: TaskKind;
        job?: string;
        limit?: number;
    }) => {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query))
            if (value !== undefined)
                params.set(key, String(value));
        return read<{
            tasks: DeviceTask[];
        }>(`devices/tasks?${params}`);
    },
    jobs: (signal?: AbortSignal) => read<{
        jobs: DeviceJob[];
    }>('devices/jobs', LEDGER, signal),
    setJobEnabled: (job: DeviceJob, enabled: boolean, csrf: string) => write<{
        job: DeviceJob;
    }>(`devices/jobs/${encodeURIComponent(job.id)}`, 'PATCH', { revision: job.revision, enabled }, csrf),
    createJob: (job: JobInput, csrf: string) => write<{
        job: DeviceJob;
        warnings?: {
            message: string;
        }[];
    }>('devices/jobs', 'POST', job, csrf),
    editJob: (id: string, change: JobInput, csrf: string) => write<{
        job: DeviceJob;
    }>(`devices/jobs/${encodeURIComponent(id)}`, 'PATCH', change, csrf),
    deleteJob: (id: string, revision: number, csrf: string) => write<{
        ok: true;
    }>(`devices/jobs/${encodeURIComponent(id)}`, 'DELETE', { revision }, csrf),
    runJob: (job: DeviceJob, csrf: string) => write<{
        task: DeviceTask;
        created: boolean;
    }>(`devices/jobs/${encodeURIComponent(job.id)}/run`, 'POST', {}, csrf),
    doctor: (signal?: AbortSignal) => read<DoctorStatus>('doctor', '/api/v1/settings/', signal),
};
