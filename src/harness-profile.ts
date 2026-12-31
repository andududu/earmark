import os from "node:os";
import path from "node:path";
export function harnessProfileHome(harness: "codex" | "claude-code", home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
    const variable = env[harness === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
    return variable ? path.resolve(variable) : path.join(home, harness === "codex" ? ".codex" : ".claude");
}
