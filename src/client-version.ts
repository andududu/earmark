import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.js";
export const REPOSITORY = fileURLToPath(new URL("../", import.meta.url));
export type UpdateStatus = {
    update_status: "current" | "update_required" | "ahead" | "unknown";
    update_reason: string;
};
export function compareClientVersion(client: string | null, supported: string, ancestor: (a: string, b: string) => boolean | null): UpdateStatus {
    const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:\+([a-f0-9]{7,40}))?$/.exec(v);
    const a = client && parse(client), b = parse(supported);
    if (!a || !b)
        return { update_status: "unknown", update_reason: "unrecognized_version" };
    for (let i = 1; i <= 3; i++)
        if (Number(a[i]) !== Number(b[i]))
            return Number(a[i]) < Number(b[i])
                ? { update_status: "update_required", update_reason: "older_version" } : { update_status: "ahead", update_reason: "newer_version" };
    if (!a[4] || !b[4])
        return { update_status: "unknown", update_reason: "revision_not_reported" };
    if (a[4] === b[4])
        return { update_status: "current", update_reason: "same_build" };
    const older = ancestor(a[4], b[4]), newer = ancestor(b[4], a[4]);
    if (older === true && newer === true)
        return { update_status: "current", update_reason: "same_revision" };
    if (older === true)
        return { update_status: "update_required", update_reason: "older_revision" };
    if (newer === true)
        return { update_status: "ahead", update_reason: "newer_revision" };
    return { update_status: "unknown", update_reason: "unrelated_or_unknown_revision" };
}
const ancestry = new Map<string, boolean>();
export function revisionAncestor(a: string, b: string): boolean | null {
    if (!/^[a-f0-9]{7,40}$/.test(a) || !/^[a-f0-9]{7,40}$/.test(b))
        return null;
    const key = `${a}:${b}`, known = ancestry.get(key);
    if (known !== undefined)
        return known;
    let answer: boolean | null;
    try {
        execFileSync("git", ["-C", REPOSITORY, "merge-base", "--is-ancestor", a, b], { timeout: 2000, stdio: "ignore" });
        answer = true;
    }
    catch (e: any) {
        answer = e.status === 1 ? false : null;
    }
    if (answer !== null) {
        if (ancestry.size > 1000)
            ancestry.clear();
        ancestry.set(key, answer);
    }
    return answer;
}
const cache = new Map<string, UpdateStatus>();
export function clientUpdateStatus(client: string | null): UpdateStatus {
    const key = client ?? "";
    if (!cache.has(key)) {
        if (cache.size > 1000)
            cache.clear();
        cache.set(key, compareClientVersion(client, VERSION, revisionAncestor));
    }
    return cache.get(key)!;
}
