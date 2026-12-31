import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EARMARK_DIR } from "./config.js";
const outcomes = new Set(["new", "healthy", "unavailable", "invalid_health", "protocol_fault", "authentication_failed",
    "configuration_invalid", "daemon_identity_changed", "daemon_not_loaded", "daemon_plist_unreadable",
    "restart_reserved", "restart_requested", "restart_unconfirmed", "native_stalled", "watchdog_stalled", "sender_stalled", "response_stalled", "repair_budget_exhausted", "restart_policy_unverified"]);
type GuardStatus = {
    scope: "daemon-http";
    installed: boolean;
    status: "not_installed" | "unavailable" | "stale" | "healthy" | "needs_attention";
    last_checked_at: string | null;
    outcome: string | null;
    restarts: number | null;
    next_restart_at: string | null;
    last_state_reset_at: string | null;
    repair_policy_verified: boolean;
};
export function readResidentHealthGuard(options: {
    directory?: string;
    plist?: string;
    now?: number;
} = {}): GuardStatus {
    const result: GuardStatus = { scope: "daemon-http", installed: false, status: "not_installed", last_checked_at: null,
        outcome: null, restarts: null, next_restart_at: null, last_state_reset_at: null, repair_policy_verified: false };
    const directory = options.directory ?? path.join(EARMARK_DIR, "resident-health-guard");
    const plist = options.plist ?? path.join(os.homedir(), "Library", "LaunchAgents", "dev.earmark.resident-health-guard.plist");
    let fd: number | undefined;
    try {
        const p = fs.lstatSync(plist);
        if (!p.isFile() || p.isSymbolicLink() || p.uid !== process.getuid?.() || (p.mode & 0o022))
            return result;
        result.installed = true;
        result.status = "unavailable";
        const d = fs.lstatSync(directory);
        if (!d.isDirectory() || d.isSymbolicLink() || d.uid !== process.getuid?.() || (d.mode & 0o077))
            return result;
        fd = fs.openSync(path.join(directory, "state.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.uid !== process.getuid?.() || (before.mode & 0o077) || before.size > 16384)
            return result;
        const state = JSON.parse(fs.readFileSync(fd, "utf8")), after = fs.fstatSync(fd), now = options.now ?? Date.now();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || state?.schema !== 1 || !outcomes.has(state.status) || !Number.isFinite(now)
            || !Number.isSafeInteger(state.last_checked_at) || state.last_checked_at < 0 || state.last_checked_at * 1000 > now + 60000
            || !Number.isSafeInteger(state.restarts) || state.restarts < 0 || !Number.isSafeInteger(state.next_restart_at) || state.next_restart_at < 0
            || state.last_state_reset_at != null && (!Number.isSafeInteger(state.last_state_reset_at) || state.last_state_reset_at < 0))
            return result;
        result.last_checked_at = new Date(state.last_checked_at * 1000).toISOString();
        result.outcome = state.status;
        result.restarts = state.restarts;
        result.next_restart_at = state.next_restart_at ? new Date(state.next_restart_at * 1000).toISOString() : null;
        result.last_state_reset_at = state.last_state_reset_at ? new Date(state.last_state_reset_at * 1000).toISOString() : null;
        result.repair_policy_verified = state.policy_verified === true;
        result.status = now - state.last_checked_at * 1000 > 60000 ? "stale" : state.status === "healthy" ? "healthy" : "needs_attention";
        return result;
    }
    catch {
        return result;
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
