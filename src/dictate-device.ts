import os from "node:os";
import path from "node:path";
export const DICTATE_APP_NAME = "Earmark Dictate.app";
export const DICTATE_LABEL = "dev.earmark.dictate";
export const dictateAppPath = (home = os.homedir()) => path.join(home, ".earmark", DICTATE_APP_NAME);
export const dictateLogPath = (home = os.homedir()) => path.join(home, ".earmark", "dictate.log");
export const dictatePlistPath = (home = os.homedir()) => path.join(home, "Library", "LaunchAgents", `${DICTATE_LABEL}.plist`);
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function dictateLaunchAgent(executable: string, logFile: string): string {
    for (const p of [executable, logFile])
        if (!path.isAbsolute(p) || /[\u0000-\u001f]/.test(p))
            throw new Error("the helper and log paths must be absolute");
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${DICTATE_LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(executable)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
`;
}
export const DICTATE_BUILD_LABEL = "dev.earmark.dictate-build";
export const dictateBuildPlistPath = (home = os.homedir()) => path.join(home, ".earmark", `${DICTATE_BUILD_LABEL}.plist`);
export const dictateBuildLogPath = (home = os.homedir()) => path.join(home, ".earmark", "dictate-build.log");
export const dictateBuildExitPath = (home = os.homedir()) => path.join(home, ".earmark", "dictate-build.exit");
export const dictateSignMode = (raw: unknown): "developer-id" | "adhoc" => raw && typeof raw === "object" && (raw as {
    sign?: unknown;
}).sign === "developer-id" ? "developer-id" : "adhoc";
export function dictateBuildAgent(script: string, dest: string, flags: string[], logFile: string, exitFile: string): string {
    for (const p of [script, dest, logFile, exitFile])
        if (!path.isAbsolute(p) || /[\u0000-\u001f]/.test(p))
            throw new Error("build paths must be absolute");
    for (const f of flags)
        if (!/^(--force|--sign|developer-id)$/.test(f))
            throw new Error("unknown build flag");
    const args = ["/bin/zsh", "-c", '/bin/zsh "$1" "$2" "${@:4}"; print -r -- $? > "$3"', "earmark-dictate-build", script, dest, exitFile, ...flags];
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${DICTATE_BUILD_LABEL}</string>
  <key>ProgramArguments</key><array>${args.map(a => `<string>${xml(a)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`;
}
