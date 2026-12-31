import type { DB } from "./db.js";
export const DEPLOY_NUDGE_AFTER_MS = 30 * 60000;
export interface DeployPreview {
    ok: boolean;
    running: string | null;
    head: string | null;
    commits: Array<{
        sha: string;
        subject: string;
    }>;
    problems: string[];
}
const unavailable = () => new Error("Deployment watching is unavailable in this source snapshot.");
export async function readDeployPreview(_cwd: string): Promise<DeployPreview> {
    throw unavailable();
}
export async function runDeployWatchPass(_db: DB, options: {
    enabled?: boolean; now?: number; read: () => Promise<DeployPreview>;
}) {
    if (options.enabled !== true) return null;
    throw unavailable();
}
export function scheduleDeployWatch(_db: DB, options: { enabled?: boolean; cwd: string }) {
    if (options.enabled === true) throw unavailable();
}
