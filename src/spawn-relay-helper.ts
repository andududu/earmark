import { spawnSync } from "node:child_process";
type Request = {
    seq: number;
    file: string;
    args: string[];
    options: Record<string, unknown>;
};
process.on("message", (message: unknown) => {
    const m = message as Request;
    if (!m || typeof m.seq !== "number")
        return;
    if (m.file === "") {
        process.send?.({ seq: m.seq, ping: true });
        return;
    }
    const r = spawnSync(m.file, m.args, m.options as Parameters<typeof spawnSync>[2]);
    const e = r.error as (Error & Record<string, unknown>) | undefined;
    const kind = (b: unknown) => b === undefined ? "undefined" : b === null ? "null" : "bytes";
    process.send?.({ seq: m.seq, pid: r.pid, status: r.status, signal: r.signal, output: r.output === null ? "null" : "array",
        stdout: r.stdout ?? null, stderr: r.stderr ?? null, stdoutKind: kind(r.stdout), stderrKind: kind(r.stderr),
        error: e ? { message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs } : null }, undefined, undefined, error => { if (error)
        process.exit(0); });
});
process.on("disconnect", () => process.exit(0));
