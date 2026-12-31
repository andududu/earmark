import fs from "node:fs";
import { execFileSync } from "node:child_process";
export function daemonKeepAlive(file: string, node: string, entry: string, read = (f: string) => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", f], { encoding: "utf8", timeout: 3000, maxBuffer: 16384 }))): boolean {
    if (!fs.existsSync(file))
        return true;
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o022) || s.size > 16384)
        throw Error("daemon_policy_unverified");
    const value = read(file);
    if (value.Label !== "dev.earmark.daemon" || JSON.stringify(value.ProgramArguments) !== JSON.stringify([node, entry, "start"]))
        throw Error("daemon_identity_changed");
    return value.KeepAlive !== false;
}
