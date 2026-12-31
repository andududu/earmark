import type { EarmarkConfig } from "./types.js";
type UpdateJob = {
    id: string;
    status: "queued" | "running" | "succeeded" | "failed";
    pid: number | null;
    started_at: string;
    finished_at: string | null;
    log_path: string;
    version?: string;
    error?: string;
    note?: string;
};
export function hubUpdateStatus(): UpdateJob | null {
    return null;
}
export function startHubUpdate(config: EarmarkConfig, options: {
    directory?: string;
    workerScript?: string;
    env?: Record<string, string>;
    id?: string;
    running?: string;
    holdAwake?: (pid: number) => void;
} = {}): UpdateJob {
    throw new Error("Updates are unavailable in this source snapshot.");
}
