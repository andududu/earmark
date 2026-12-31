import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Pane } from "./tmux-runtime.js";
import type { WakeRequest } from "./wake-requests.js";
type Identity = {
    machine: string; handle?: string | null; session_uuid: string;
    harness: string; tmux_target: string; updated_at: string;
};
const expand = (file: string) => file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
function exists(file: string): boolean {
    try { fs.lstatSync(expand(file)); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}
// Every configured held lock blocks follow-up reviews. Deployments can choose
// lock paths in their settings; this build has no machine-specific exception.
export function secondPassBlocked(options: {
    locks?: string[]; lockHeld?: (file: string) => boolean;
    readLock?: (file: string) => string;
}, _identities: Identity[], _pane: Pane, _panes: () => Pane[], _target: (id: string) => string, _now: () => number) {
    return (requests: WakeRequest[]): boolean => {
        if (!requests.length || !requests.every(request => request.kind === "second_pass")) return false;
        try { return (options.locks ?? []).some(options.lockHeld ?? exists); }
        catch { return true; }
    };
}
