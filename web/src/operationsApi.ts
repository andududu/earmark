import { ownerRequest, SettingsError } from './settingsApi';
const BASE = '/api/v1/ledger/autonomy/';
export interface OperationsAccess {
    csrf: string | null;
    executionEnabled: boolean;
}
export interface GoalInstruction {
    reference: string;
    contentHash: string;
    text: string;
}
export interface Goal {
    goalId: string;
    revision: number;
    title: string;
    state: string;
    instruction: GoalInstruction;
    createdAt: string;
}
export interface GoalHistory {
    revisions: Goal[];
    complete: boolean;
}
export interface Assignment {
    assignmentId: string;
    goalId: string;
    goalRevision: number;
    parentAssignmentId: string | null;
    role: 'coordinator' | 'worker';
    state: string;
    effective: {
        allowed: boolean;
        reason: string | null;
        goalRevision: number | null;
    };
    binding: {
        machine: string | null;
        harness: string;
    };
    identity: {
        handle: string;
        verified: boolean;
    };
    sharedChannel: {
        address: string;
        membership: string;
    } | null;
    runtime: {
        activity: string;
        reason: string;
    };
}
export interface Hierarchy {
    asOf: string;
    truncated: boolean;
    nodes: Assignment[];
}
export type Schedule = {
    kind: 'interval';
    seconds: number;
    anchor: string;
} | {
    kind: 'daily';
    timeZone: string;
    hour: number;
    minute: number;
} | {
    kind: 'once';
    at: string;
};
export interface Job {
    jobId: string;
    revision: number;
    title: string;
    goalId: string;
    enabled: boolean;
    schedule: Schedule;
    supervisorAssignmentId: string;
    notifierHandle: string;
    batchLimit: number;
    leaseSeconds: number;
    supervisor: {
        operations: string[];
        revokedAt: string | null;
    } | null;
    nextSlotPreview: {
        dueSlot: string;
        coalescedSlots: number;
    } | null;
    readiness: {
        canRun: boolean;
        reason: string | null;
    };
    device: {
        machine: string;
        connected: boolean;
    } | null;
    executionEnabled: boolean;
}
export interface Candidates {
    machines: {
        machineId: number;
        name: string;
        connected: boolean;
    }[];
    agents: {
        handle: string;
        machine: string;
        machineId: number;
        harness: string;
        eligible: boolean;
        reason: string | null;
    }[];
}
export interface Run {
    runId: string;
    jobId: string;
    trigger: string;
    dueSlot: string;
    state: string;
    coalescedSlots: number;
    leaseGeneration: number;
    evidenceHash: string | null;
    createdAt: string;
    updatedAt: string;
    completion: {
        complete: boolean;
        closed: boolean;
        stall: {
            since: string;
            cause: string;
            detail: string;
        } | null;
        wake: {
            status: string;
            reason: string | null;
        } | null;
    } | null;
}
const unusable = () => new SettingsError(503, { error: 'Couldn’t read the hub’s reply.' });
const text = (value: unknown) => typeof value === 'string';
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const node = (value: unknown): value is Assignment => {
    const n = value as Assignment;
    return !!n && typeof n === 'object' && text(n.assignmentId) && text(n.goalId) && count(n.goalRevision)
        && (n.role === 'coordinator' || n.role === 'worker') && text(n.state)
        && !!n.effective && typeof n.effective.allowed === 'boolean'
        && !!n.binding && !!n.identity && text(n.identity.handle) && typeof n.identity.verified === 'boolean'
        && !!n.runtime && text(n.runtime.activity);
};
const job = (value: unknown): value is Job => {
    const j = value as Job;
    return !!j && typeof j === 'object' && text(j.jobId) && count(j.revision) && text(j.title) && text(j.goalId)
        && typeof j.enabled === 'boolean' && !!j.schedule && text((j.schedule as {
        kind: string;
    }).kind)
        && !!j.readiness && typeof j.readiness.canRun === 'boolean'
        && (j.readiness.reason === null || text(j.readiness.reason))
        && typeof j.executionEnabled === 'boolean';
};
const run = (value: unknown): value is Run => {
    const r = value as Run;
    return !!r && typeof r === 'object' && text(r.runId) && text(r.state) && text(r.trigger) && text(r.dueSlot)
        && count(r.leaseGeneration);
};
const candidate = (value: unknown) => {
    const a = value as Candidates['agents'][number];
    return !!a && text(a.handle) && count(a.machineId) && typeof a.eligible === 'boolean';
};
const goal = (value: unknown): value is Goal => {
    const g = value as Goal;
    return !!g && typeof g === 'object' && text(g.goalId) && count(g.revision) && text(g.title) && text(g.state)
        && !!g.instruction && text(g.instruction.text) && text(g.instruction.contentHash);
};
const read = <T,>(path: string) => ownerRequest<T>(path, 'GET', undefined, undefined, BASE);
const write = <T,>(path: string, body: unknown, csrf: string) => ownerRequest<T>(path, 'POST', body, csrf, BASE);
export const AUTONOMY_ABSENT = 404;
export const operationsApi = {
    access: async (): Promise<OperationsAccess> => {
        const data = await read<{
            csrf: unknown;
            executionEnabled: unknown;
        }>('access');
        if (!data || (data.csrf !== null && !text(data.csrf)) || typeof data.executionEnabled !== 'boolean')
            throw unusable();
        return { csrf: data.csrf as string | null, executionEnabled: data.executionEnabled };
    },
    hierarchy: async (): Promise<Hierarchy> => {
        const data = await read<{
            asOf: unknown;
            coverage?: {
                truncated?: unknown;
            };
            nodes: unknown;
        }>('hierarchy');
        if (!data || !Array.isArray(data.nodes) || !data.nodes.every(node))
            throw unusable();
        return { asOf: text(data.asOf) ? (data.asOf as string) : '', truncated: data.coverage?.truncated === true, nodes: data.nodes };
    },
    jobs: async (): Promise<Job[]> => {
        const data = await read<{
            jobs: unknown;
        }>('jobs');
        if (!data || !Array.isArray(data.jobs) || !data.jobs.every(job))
            throw unusable();
        return data.jobs;
    },
    runs: async (jobId: string, limit = 5): Promise<Run[]> => {
        const data = await read<{
            runs: unknown;
        }>(`jobs/${encodeURIComponent(jobId)}/runs?limit=${limit}`);
        if (!data || !Array.isArray(data.runs) || !data.runs.every(run))
            throw unusable();
        return data.runs;
    },
    goal: async (goalId: string): Promise<Goal> => {
        const data = await read<{
            goal: unknown;
        }>(`goals/${encodeURIComponent(goalId)}`);
        if (!data || !goal(data.goal))
            throw unusable();
        return data.goal;
    },
    goalHistory: async (goalId: string, limit = 20): Promise<GoalHistory> => {
        const data = await read<{
            revisions: unknown;
            coverage?: {
                complete?: unknown;
            };
        }>(`goals/${encodeURIComponent(goalId)}/history?limit=${limit}`);
        if (!data || !Array.isArray(data.revisions) || !data.revisions.every(goal))
            throw unusable();
        return { revisions: data.revisions, complete: data.coverage?.complete === true };
    },
    candidates: async (): Promise<Candidates> => {
        const data = await read<{
            machines: unknown;
            agents: unknown;
        }>('candidates');
        if (!data || !Array.isArray(data.machines) || !Array.isArray(data.agents) || !data.agents.every(candidate))
            throw unusable();
        return data as unknown as Candidates;
    },
    createJob: async (input: {
        title: string;
        goalId: string;
        machineId: number;
        schedule: Schedule;
        supervisorAssignmentId: string;
        notifierHandle: string;
    }, csrf: string): Promise<Job> => {
        const data = await write<{
            job: unknown;
        }>('jobs', {
            schemaVersion: 1, title: input.title, goalId: input.goalId, machineId: input.machineId,
            schedule: input.schedule, supervisorAssignmentId: input.supervisorAssignmentId,
            supervisorOperations: ['job:read', 'run:write', 'continuation:request'],
            notifierHandle: input.notifierHandle, batchLimit: 5, leaseSeconds: 300,
        }, csrf);
        if (!data || !job(data.job))
            throw unusable();
        return data.job;
    },
    setJobEnabled: async (jobId: string, expectedRevision: number, enabled: boolean, csrf: string): Promise<Job> => {
        const data = await write<{
            job: unknown;
        }>(`jobs/${encodeURIComponent(jobId)}/revisions`, { schemaVersion: 1, expectedRevision, enabled }, csrf);
        if (!data || !job(data.job))
            throw unusable();
        return data.job;
    },
    requestRun: async (jobId: string, csrf: string): Promise<{
        run: Run;
        note: string;
    }> => {
        const data = await write<{
            run: unknown;
            note: unknown;
        }>(`jobs/${encodeURIComponent(jobId)}/runs`, { schemaVersion: 1 }, csrf);
        if (!data || !run(data.run))
            throw unusable();
        return { run: data.run, note: text(data.note) ? (data.note as string) : '' };
    },
    releaseRun: async (target: Run, csrf: string): Promise<Run> => {
        const data = await write<{
            run: unknown;
        }>(`runs/${encodeURIComponent(target.runId)}/release`, {
            schemaVersion: 1, expectedState: target.state, expectedLeaseGeneration: target.leaseGeneration,
            expectedEvidenceHash: target.evidenceHash ?? null,
        }, csrf);
        if (!data || !run(data.run))
            throw unusable();
        return data.run;
    },
};
