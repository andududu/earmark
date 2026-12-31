import type { HubPerformance } from "./hub-performance.js";
const phases = new Set(["setup", "binding", "native_identity", "recovery", "pending_intents",
    "request_load", "worker_selection", "transcript_idle", "dispatch_decision", "writes", "executable",
    "dispatch_hook", "dispatch_qualification", "dispatch_work", "dispatch_prompt", "dispatch_tmux", "dispatch_identity"] as const);
export type ResidentSyncPhase = typeof phases extends Set<infer T> ? T : never;
const identitySteps = new Set(["checks", "panes", "target", "processes", "candidate_ps", "ancestry",
    "transcript", "config_home", "session_records", "birth_start", "proc_fd", "lsof"] as const);
const identityCommands = new Set(["ps", "lsof", "tmux_list", "tmux_capture", "tmux_other", "other"] as const);
export type ResidentIdentityStep = typeof identitySteps extends Set<infer T> ? T : never;
export type ResidentIdentityCommand = typeof identityCommands extends Set<infer T> ? T : never;
const tmuxReads = new Set(["steer_reconcile_empty", "steer_reconcile_running", "steer_pick", "steer_before_paste",
    "steer_settle", "wake_running", "wake_idle", "wake_final_idle", "prompt_limit"] as const);
export type ResidentTmuxRead = typeof tmuxReads extends Set<infer T> ? T : never;
type Observer = {
    phase: (label: ResidentSyncPhase) => (() => void) | undefined;
    identityStep?: (label: ResidentIdentityStep) => (() => void) | undefined;
    identitySubprocess?: (label: ResidentIdentityCommand) => (() => void) | undefined;
    tmuxRead?: (label: ResidentTmuxRead) => (() => void) | undefined;
};
let observer: Observer | undefined;
export function observeResidentSyncPhases(value: Observer): () => void {
    observer = value;
    return () => { if (observer === value)
        observer = undefined; };
}
export function residentPhase(label: ResidentSyncPhase): void {
    if (!phases.has(label))
        return;
    try {
        observer?.phase(label);
    }
    catch { }
}
export function residentSyncWork<T>(label: ResidentSyncPhase, work: () => T): T {
    let restore: (() => void) | undefined;
    if (phases.has(label)) {
        try {
            restore = observer?.phase(label);
        }
        catch { }
    }
    try {
        return work();
    }
    finally {
        try {
            restore?.();
        }
        catch { }
    }
}
export function residentIdentityWork<T>(label: ResidentIdentityStep, work: () => T): T {
    let restore: (() => void) | undefined;
    if (identitySteps.has(label)) {
        try {
            restore = observer?.identityStep?.(label);
        }
        catch { }
    }
    try {
        return work();
    }
    finally {
        try {
            restore?.();
        }
        catch { }
    }
}
export function residentIdentitySubprocess<T>(label: ResidentIdentityCommand | (() => ResidentIdentityCommand), work: () => T): T {
    let restore: (() => void) | undefined;
    try {
        if (observer?.identitySubprocess) {
            const value = typeof label === "function" ? label() : label;
            if (identityCommands.has(value))
                restore = observer.identitySubprocess(value);
        }
    }
    catch { }
    try {
        return work();
    }
    finally {
        try {
            restore?.();
        }
        catch { }
    }
}
export function residentTmuxRead<T>(label: ResidentTmuxRead, work: () => T): T {
    let restore: (() => void) | undefined;
    if (tmuxReads.has(label)) {
        try {
            restore = observer?.tmuxRead?.(label);
        }
        catch { }
    }
    try {
        return work();
    }
    finally {
        try {
            restore?.();
        }
        catch { }
    }
}
export async function residentTickWork(receipts: () => void, runtime: () => Promise<void>, performance?: HubPerformance): Promise<void> {
    const measure = <T>(label: string, work: () => T): T => performance ? performance.task(label, work) : work();
    measure("resident_receipts", receipts);
    await measure("resident_runtime", runtime);
}
