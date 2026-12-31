export type DriftState = "current" | "restart_required" | "behind" | "ahead" | "diverged" | "unknown";
export interface CheckoutFacts {
    head: string | null;
    branch: string | null;
    dirty: number | null;
    dirty_paths?: string[];
    running: string;
}
export interface Drift {
    state: DriftState;
    supported: string;
    running: string | null;
    checkout: string | null;
    branch: string | null;
    local_changes: number | null;
    update_available: boolean;
    restart_available: boolean;
    reason: string;
}
export const DIRTY_PATHS_MAX = 10, DIRTY_PATH_CHARS = 200;
export function porcelainPaths(statusZ: string): string[] {
    const entries = statusZ.split("\0"), paths: string[] = [];
    for (let i = 0; i < entries.length && paths.length < DIRTY_PATHS_MAX; i++) {
        const entry = entries[i];
        if (entry.length < 4)
            continue;
        if (/[RC]/.test(entry.slice(0, 2)))
            i++;
        const name = entry.slice(3).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, DIRTY_PATH_CHARS);
        if (name)
            paths.push(name);
    }
    return paths;
}
export type Ancestor = (a: string, b: string) => boolean | null;
const revision = (version: string | null) => version ? /^\d+\.\d+\.\d+\+([a-f0-9]{7,40})$/.exec(version)?.[1] ?? null : null;
const same = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
export function sameBuild(a: string | null, b: string | null): boolean {
    if (!a || !b)
        return false;
    if (a === b)
        return true;
    const x = /^(.+)\+([a-f0-9]{7,40})$/.exec(a), y = /^(.+)\+([a-f0-9]{7,40})$/.exec(b);
    return !!x && !!y && x[1] === y[1] && same(x[2], y[2]);
}
function relation(a: string, b: string, ancestor: Ancestor): "same" | "behind" | "ahead" | "diverged" | "unknown" {
    if (same(a, b))
        return "same";
    const older = ancestor(a, b), newer = ancestor(b, a);
    if (older === null || newer === null)
        return "unknown";
    if (older && newer)
        return "same";
    return older ? "behind" : newer ? "ahead" : "diverged";
}
export function classifyDrift(input: {
    supported: string;
    running: string | null;
    checkout: CheckoutFacts | null;
    hub: boolean;
    ancestor: Ancestor;
}): Drift {
    const { supported, running, hub, ancestor } = input;
    const checkout = input.checkout && sameBuild(input.checkout.running, running) ? input.checkout : null;
    const base = { supported, running, checkout: checkout?.head ?? null, branch: checkout?.branch ?? null,
        local_changes: checkout ? checkout.dirty : null, update_available: false, restart_available: false };
    const target = revision(supported), built = revision(running);
    if (!target || !built)
        return { ...base, state: "unknown", reason: running ? "unrecognized_version" : "version_not_reported" };
    const head = checkout?.head ?? null;
    const clean = !!checkout && checkout.dirty === 0 && checkout.branch !== null;
    if (head && !same(head, built)) {
        const next = relation(head, target, ancestor);
        return { ...base, state: "restart_required", reason: `checkout_${next}`,
            restart_available: !hub, update_available: !hub && clean && next === "behind" };
    }
    const now = relation(built, target, ancestor);
    if (now === "same")
        return { ...base, state: "current", reason: "same_build" };
    if (now === "unknown")
        return { ...base, state: "unknown", reason: "unknown_commit" };
    if (now === "behind")
        return { ...base, state: "behind", reason: "older_revision", update_available: !hub && clean && head !== null };
    return { ...base, state: now, reason: now === "ahead" ? "newer_revision" : "diverged_branch" };
}
