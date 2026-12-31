import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { findBin } from "./bin.js";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{0,62}$/;
export type DeliveredCapability = {
    assignmentId: string;
    bindingGeneration: number;
    machine: string;
    handle: string;
    capabilityId: string;
    operations: string[];
    expiresAt: number;
    path: string;
};
type Fetch = typeof fetch;
export type Ssh = (host: string, remoteCommand: string, stdin: string) => Promise<void>;
export const capabilityFileName = (assignmentId: string, generation: number) => {
    if (!UUID.test(assignmentId) || !Number.isSafeInteger(generation) || generation < 1)
        throw new Error("Invalid assignment binding");
    return `${assignmentId}-g${generation}.json`;
};
export const capabilityDir = (home = os.homedir()) => path.join(home, ".earmark", "autonomy", "capabilities");
export function readPrivateToken(file: string): {
    token: string;
    record: Record<string, unknown>;
} {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid()))
        throw new Error("The capability file must be a regular 0600 file owned by you.");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof record?.token !== "string" || !record.token.startsWith("em_autonomy_"))
        throw new Error("No autonomy capability in that file.");
    return { token: record.token, record };
}
function writeLocal(file: string, body: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(file), 0o700);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
}
const realSsh: Ssh = (host, remoteCommand, stdin) => new Promise((resolve, reject) => {
    const bin = findBin("ssh");
    if (!bin)
        return reject(new Error("ssh is not available on this device"));
    const child = execFile(bin, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, remoteCommand], { timeout: 30000 }, error => error ? reject(new Error(`Delivery to ${host} failed; nothing was written there.`)) : resolve());
    child.stdin?.end(stdin);
});
export type PrivateDir = "capabilities" | "standing";
const PRIVATE_NAME: Record<PrivateDir, RegExp> = {
    capabilities: /^[a-f0-9-]+-g\d+\.json$/,
    standing: /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/,
};
export async function writeDeviceFile(input: {
    machine: string;
    localMachine: string;
    localRoot?: string;
    dir: PrivateDir;
    name: string;
    body: string;
    ssh?: Ssh;
}): Promise<string> {
    if (!HOST.test(input.machine) || !PRIVATE_NAME[input.dir]?.test(input.name))
        throw new Error("Invalid delivery target.");
    if (input.machine === input.localMachine) {
        const where = path.join(input.localRoot ?? path.join(os.homedir(), ".earmark"), "autonomy", input.dir, input.name);
        writeLocal(where, input.body);
        return where;
    }
    const remote = `umask 077 && d="$HOME/.earmark/autonomy/${input.dir}" && mkdir -p "$d" && chmod 700 "$d" && ` +
        `cat > "$d/${input.name}.tmp" && chmod 600 "$d/${input.name}.tmp" && mv -f "$d/${input.name}.tmp" "$d/${input.name}"`;
    await (input.ssh ?? realSsh)(input.machine, remote, input.body);
    return `~/.earmark/autonomy/${input.dir}/${input.name}`;
}
export async function writeCapabilityFile(input: {
    machine: string;
    localMachine: string;
    home?: string;
    name: string;
    body: string;
    ssh?: Ssh;
}): Promise<string> {
    return writeDeviceFile({ machine: input.machine, localMachine: input.localMachine, localRoot: path.join(input.home ?? os.homedir(), ".earmark"),
        dir: "capabilities", name: input.name, body: input.body, ssh: input.ssh });
}
export async function deliverChildCapability(input: {
    hubUrl: string;
    parentFile: string;
    childAssignmentId: string;
    operations: string[];
    ttlSeconds: number;
    localMachine: string;
    home?: string;
    fetch?: Fetch;
    ssh?: Ssh;
}): Promise<DeliveredCapability> {
    if (!UUID.test(input.childAssignmentId))
        throw new Error("Name the child by its assignment id.");
    const { token: parentToken } = readPrivateToken(input.parentFile);
    const request = (route: string, init: RequestInit = {}) => (input.fetch ?? fetch)(`${input.hubUrl}/api/v1/ledger/autonomy${route}`, { ...init, headers: { authorization: `Bearer ${parentToken}`, "content-type": "application/json" } });
    const access = await request("/access");
    if (!access.ok)
        throw new Error("The parent capability is not valid.");
    const me = ((await access.json()) as any).principal as {
        kind: string;
        assignmentId: string;
        generation: number;
    };
    if (me?.kind !== "assignment")
        throw new Error("Deliver with an assignment capability.");
    const tree = await request("/hierarchy");
    if (!tree.ok)
        throw new Error("The hierarchy is not readable with this capability.");
    const node = (((await tree.json()) as any).nodes as any[]).find(n => n.assignmentId === input.childAssignmentId);
    if (!node || node.parentAssignmentId !== me.assignmentId)
        throw new Error("That assignment is not your direct child.");
    const machine = node.binding?.machine, handle = node.identity?.handle;
    if (typeof machine !== "string" || !HOST.test(machine) || typeof handle !== "string" || !node.identity?.verified)
        throw new Error("The child's device binding is not verified; nothing was minted.");
    const minted = await request(`/assignments/${input.childAssignmentId}/capabilities`, { method: "POST", body: JSON.stringify({ operations: input.operations, ttlSeconds: input.ttlSeconds }) });
    if (!minted.ok)
        throw new Error(`The hub refused the capability (${minted.status}).`);
    const cap = await minted.json() as {
        id: string;
        token: string;
        assignmentId: string;
        bindingGeneration: number;
        operations: string[];
        expiresAt: number;
    };
    if (cap.assignmentId !== input.childAssignmentId || cap.bindingGeneration !== node.bindingGeneration)
        throw new Error("The child was rebound while minting; nothing was written.");
    const name = capabilityFileName(cap.assignmentId, cap.bindingGeneration);
    const body = JSON.stringify({ schemaVersion: 1, kind: "earmark_autonomy_capability", assignmentId: cap.assignmentId, bindingGeneration: cap.bindingGeneration,
        machine, harness: node.binding.harness, sessionUuid: node.binding.sessionUuid, handle, capabilityId: cap.id, operations: cap.operations,
        expiresAt: cap.expiresAt, token: cap.token }) + "\n";
    const where = await writeCapabilityFile({ machine, localMachine: input.localMachine, home: input.home, name, body, ssh: input.ssh });
    return { assignmentId: cap.assignmentId, bindingGeneration: cap.bindingGeneration, machine, handle, capabilityId: cap.id, operations: cap.operations, expiresAt: cap.expiresAt, path: where };
}
export async function verifyOwnCapability(input: {
    hubUrl: string;
    file: string;
    sessionUuid?: string;
    fetch?: Fetch;
}): Promise<{
    ok: true;
    assignmentId: string;
    bindingGeneration: number;
    capabilityId: string;
    expiresAt: number;
}> {
    const { token, record } = readPrivateToken(input.file);
    if (input.sessionUuid && record.sessionUuid !== input.sessionUuid)
        throw new Error("This capability belongs to another session.");
    const response = await (input.fetch ?? fetch)(`${input.hubUrl}/api/v1/ledger/autonomy/access`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok)
        throw new Error("The hub does not accept this capability.");
    const who = ((await response.json()) as any).principal;
    if (who?.kind !== "assignment" || who.assignmentId !== record.assignmentId || who.generation !== record.bindingGeneration || who.capabilityId !== record.capabilityId)
        throw new Error("The hub's answer does not match this file.");
    return { ok: true, assignmentId: who.assignmentId, bindingGeneration: who.generation, capabilityId: who.capabilityId, expiresAt: who.expiresAt };
}
