export type ResidentStatePaths = {
    workspace: string;
    root: string;
    directory: string;
    session: string;
    handover: string;
};
export type ResidentStateVerification = {
    workspace: string;
    session_uuid?: string;
    pane_id?: string;
    launch_id: number;
};
export function defaultResidentStateRoot(): string;
export function isResidentStateRetryable(error: unknown): boolean;
export function residentStatePaths(cwd: string, root?: string): ResidentStatePaths;
export function ensureResidentStateDirectory(paths: ResidentStatePaths, create?: boolean): void;
export function checkPrivateResidentFile(file: string): import('node:fs').Stats | undefined;
export function readPrivateResidentRecord(file: string): Record<string, any>;
export function writePrivateResidentRecord(file: string, state: Record<string, unknown>, options?: {
    expected?: Record<string, unknown>;
    exclusive?: boolean;
}): void;
export function readResidentBinding(cwd: string, expected?: Record<string, unknown>, root?: string): Record<string, any>;
export function migrateResidentRecord(paths: ResidentStatePaths, kind: 'session' | 'handover', verify: (state: Record<string, any>) => Promise<ResidentStateVerification>, options?: {
    allowed?: boolean;
    expected?: Record<string, unknown>;
}): Promise<{
    migrated: boolean;
    state: Record<string, any>;
}>;
export function retireLegacyResidentRecord(paths: ResidentStatePaths, kind: 'session' | 'handover', verify: (state: Record<string, any>) => Promise<ResidentStateVerification>): Promise<{
    retired: boolean;
}>;
export function verifyResidentBindingWithHub(state: Record<string, any>, paths: ResidentStatePaths, config: any): Promise<ResidentStateVerification>;
