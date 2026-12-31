import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANTIGRAVITY_MODELS, antigravityEffort } from "./launch-defaults.js";
function settings(file: string): Record<string, any> {
    let fd: number;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT")
            return {};
        throw new Error("Google launch configuration cannot be checked; no agent was started.");
    }
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024 * 1024)
            throw new Error();
        const value = JSON.parse(fs.readFileSync(fd, "utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error();
        return value;
    }
    catch {
        throw new Error("Google launch configuration is invalid; no agent was started.");
    }
    finally {
        fs.closeSync(fd);
    }
}
export function assertGoogleSubscriptionConfiguration(home = os.homedir()): void {
    const cli = settings(path.join(home, ".gemini/antigravity-cli/settings.json"));
    const shared = settings(path.join(home, ".gemini/config/config.json"));
    if ([cli, shared, shared.userSettings].some(scope => scope != null && Object.hasOwn(scope, "useG1Credits") && scope.useG1Credits !== false))
        throw new Error("Google credit overages are enabled or unclear in the checked configuration. Owner must disable them before Earmark launches a subscription session.");
    if ((cli.modelProvider != null && cli.modelProvider !== "") || cli.gcp != null ||
        cli.enableAdc || shared.enableAdc || shared.userSettings?.enableAdc || shared.gcp || shared.userSettings?.gcp)
        throw new Error("Google is configured for API or Cloud access. Owner must select their personal subscription sign-in; Earmark will not switch accounts or use paid API access.");
}
export const GOOGLE_SUBSCRIPTION_SETTINGS = {
    modelProvider: "", useG1Credits: false, toolPermission: "always-proceed",
    allowNonWorkspaceAccess: false, editorMode: "default", altScreenMode: "always",
} as const;
export function googleSubscriptionEnvironment(agentPath: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
    const safe: Record<string, string> = { HOME: home, PATH: agentPath, TERM: "xterm-256color", SHELL: "/bin/zsh", AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY"])
        if (env[key])
            safe[key] = env[key]!;
    return ["/usr/bin/env", "-i", ...Object.entries(safe).map(([key, value]) => `${key}=${value}`)];
}
export function googleLaunchError(l: {
    model?: string | null;
    reasoning_effort?: string | null;
    resume_uuid?: unknown;
    copy_source_uuid?: unknown;
    incognito?: unknown;
    system_prompt?: unknown;
    requested_by?: string | null;
    launch_mode?: unknown;
}): string | null {
    if (l.resume_uuid != null && (typeof l.resume_uuid !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(l.resume_uuid)))
        return "Antigravity revive needs the saved conversation's id.";
    if (l.copy_source_uuid || l.incognito || l.system_prompt || l.requested_by === "resident:primary")
        return "Antigravity currently supports ordinary launches and revives only, without standing instructions.";
    const effort = antigravityEffort(l.model);
    if (effort === null || l.reasoning_effort !== effort)
        return `Antigravity runs only ${ANTIGRAVITY_MODELS.map(([model, level]) => `${model} (effort ${level})`).join(", ")}.`;
    if (l.launch_mode != null && !(GOOGLE_MODES as readonly unknown[]).includes(l.launch_mode))
        return `Antigravity mode must be one of ${GOOGLE_MODES.join(", ")}.`;
    return null;
}
export const GOOGLE_MODES = ["plan", "auto"] as const;
export type GoogleMode = typeof GOOGLE_MODES[number];
export const googleMode = (value: unknown): GoogleMode | null => value == null || value === "" ? "plan" : (GOOGLE_MODES as readonly unknown[]).includes(value) ? value as GoogleMode : null;
export function googleQuota(screen: string): {
    kind: "quota";
    line: string;
} | null {
    const line = screen.split("\n").find(row => /^\s*⚠\uFE0F?\s*(?:(?:Individual|Plan|Usage|Weekly|Five[- ]hour|5-hour) )?quota\b[^.\n]{0,60}\b(?:reached|exceeded|exhausted|used up)\b/i.test(row));
    return line ? { kind: "quota", line: line.trim().slice(0, 240) } : null;
}
export function currentGoogleQuota(screen: string): string | null {
    const rows = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(-40);
    let composer = rows.length;
    for (let i = rows.length - 1; i >= 0; i--)
        if (/^>(?:\s|$)/.test(rows[i])) {
            composer = i;
            break;
        }
    let last = -1;
    for (let i = 0; i < composer; i++)
        if (googleQuota(rows[i]))
            last = i;
    if (last < 0 || rows.slice(last + 1, composer).some(r => /^>\s*\S|^▸ |⎿/.test(r)))
        return null;
    return googleQuota(rows[last])!.line;
}
const rule = (line: string) => /^─{10,}$/.test(line.trim());
const GHOST: Record<GoogleMode, RegExp> = {
    plan: /^Plan mode: research & plan only \(shift\+tab to cycle\)$/,
    auto: /^Auto mode: edits & safe commands auto-approved \(shift\+tab to cycle\)$/,
};
const FOOTER_MODEL: Record<string, string> = { "gemini-4-neon": "Gemini 4 Neon", "claude-opus-5-5": "Claude Opus 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5" };
const FOOTER_MODELS = ANTIGRAVITY_MODELS.flatMap(([id, effort]) => {
    const label = FOOTER_MODEL[id.slice(0, -(effort.length + 1))];
    if (!label)
        throw new Error(`No agy footer name for ${id}`);
    const names = label === "Gemini 4 Neon" ? [label, "Gemini Neon"] : [label];
    return names.map(name => `${name.replace(/\./g, "\\.").replace(/ /g, "\\s+")}\\s*·\\s*${effort}`);
}).join("|");
const FOOTER_MODE: Record<GoogleMode, RegExp> = {
    plan: new RegExp(`^(?:\\? for shortcuts\\s+)?(?:plan\\s*·\\s*)?(?:${FOOTER_MODELS})$`),
    auto: new RegExp(`^(?:\\? for shortcuts\\s+)?auto\\s*·\\s*(?:${FOOTER_MODELS})$`),
};
export function googleComposer(screen: string, ansi: string, position: string): GoogleComposer | null {
    const [x, y, mode] = position.split("|").map(Number), rows = screen.split("\n");
    const launchMode = googleMode(position.split("|")[3]);
    if (!launchMode)
        return null;
    if (mode !== 0 || !Number.isInteger(x) || !Number.isInteger(y) || x < 1 || y < 1 || y >= rows.length)
        return null;
    if (/↑\/↓ Navigate|enter (?:Select|Confirm)|esc to cancel|esc to interrupt/i.test(screen))
        return null;
    if (rows.some(row => !row.startsWith("  ") && /Gemini API key|Use a Google Cloud project|not signed in|login required/i.test(row)))
        return null;
    const below = rows.slice(y + 1).filter(row => row.trim());
    const footer = googleTaskFooter(below) ?? googleSubagentFooter(below);
    if (!footer)
        return null;
    const hinted = /^\? for shortcuts\s/.test(footer[1].trim());
    if (!FOOTER_MODE[launchMode].test(footer[1].trim()))
        return null;
    let start = y;
    while (start > 0 && y - start < 60 && !/^>($| )/.test(rows[start]))
        start--;
    if (!/^>($| )/.test(rows[start]) || !rule(rows[start - 1] ?? ""))
        return null;
    const clipped = GOOGLE_CLIPPED.exec(rows[start]);
    if (clipped) {
        const hidden = Number(clipped[1]), shown = rows.slice(start + 1, y + 1);
        if (hidden > GOOGLE_CLIPPED_ROWS_MAX || !shown.length || !greyAfter(ansi, start, 2))
            return null;
        if (rows[y].slice(x).trim() || x < 2 || shown.some(row => row && !row.startsWith("  ")))
            return null;
        const visible = shown.map(row => row.slice(2).trimEnd());
        return { text: visible.join("\n"), empty: false, clipped: { hidden, rows: visible } };
    }
    if (rows[y].slice(x).trim()) {
        if (!hinted || start !== y || x !== 2 || !GHOST[launchMode].test(rows[y].slice(2)) || !greyAfter(ansi, y, 2))
            return null;
        return { text: "", empty: true };
    }
    const text = rows.slice(start, y + 1).map((row, i) => i === 0 ? row.slice(2) : row.trim()).join("\n").trim();
    if (!hinted && !text)
        return null;
    return { text, empty: !text && start === y && x <= 2 };
}
export type GoogleComposer = {
    text: string;
    empty: boolean;
    clipped?: {
        hidden: number;
        rows: string[];
    };
};
const GOOGLE_CLIPPED = /^> ↑ ([1-9]\d{0,3}) more lines?$/;
export const GOOGLE_CLIPPED_ROWS_MAX = 4001;
export function googleComposerLayout(text: string, width: number): string[] | null {
    const columns = width - 4;
    if (!Number.isSafeInteger(columns) || columns < 16)
        return null;
    const out: string[] = [];
    for (const line of text.split("\n")) {
        let rest = line;
        while (rest.length > columns) {
            const cut = rest.lastIndexOf(" ", columns);
            if (cut <= 0) {
                out.push(rest.slice(0, columns));
                rest = rest.slice(columns);
            }
            else {
                out.push(rest.slice(0, cut));
                rest = rest.slice(cut + 1);
            }
        }
        out.push(rest);
    }
    return out.map(row => row.trimEnd());
}
export function googleClippedHolds(clipped: NonNullable<GoogleComposer["clipped"]>, text: string, width: number): boolean {
    const layout = googleComposerLayout(text, width);
    if (!layout || clipped.hidden < 1 || clipped.hidden > GOOGLE_CLIPPED_ROWS_MAX || !clipped.rows.length)
        return false;
    if (layout.length !== clipped.hidden + clipped.rows.length)
        return false;
    return clipped.rows.every((row, i) => row === layout[clipped.hidden + i]);
}
const TASK_ROW = /^● \[\d{2}:\d{2}:\d{2}\] \S.{0,200}$/;
const TASK_SUFFIX = /\s*·\s*([1-9]\d?) task\(s\)\s*·\s*\/tasks$/;
const TASK_MORE = /^↓ ([1-9]\d?) more$/;
function googleTaskFooter(below: string[]): [
    string,
    string
] | null {
    if (below.length < 2)
        return null;
    if (below.length === 2)
        return rule(below[0]) && !TASK_SUFFIX.test(below[1].trim()) && !SUBAGENT_SUFFIX.test(below[1].trim()) ? [below[0], below[1]] : null;
    const listed = below.slice(1, -2), last = below.at(-1)!.trim(), count = TASK_SUFFIX.exec(last);
    const more = listed.length > 1 ? TASK_MORE.exec(listed.at(-1)!.trim()) : null;
    const tasks = more ? listed.slice(0, -1) : listed;
    if (!count || !tasks.length || tasks.length + (more ? Number(more[1]) : 0) > Number(count[1]) || !rule(below[0]) || !rule(below.at(-2)!))
        return null;
    if (!tasks.every(row => TASK_ROW.test(row.trim())))
        return null;
    return [below.at(-2)!, last.replace(TASK_SUFFIX, "")];
}
const SUBAGENT_ROW = /^● Agent\([^()\n]{1,200}\) · \S.{0,300}$/;
const SUBAGENT_SUFFIX = /\s*·\s*([1-9]\d?) subagent\(s\)$/;
function googleSubagentFooter(below: string[]): [
    string,
    string
] | null {
    const agents = below.slice(1, -2), last = below.at(-1)?.trim() ?? "", count = SUBAGENT_SUFFIX.exec(last);
    if (!count || below.length < 4 || !rule(below[0]) || !rule(below.at(-2)!))
        return null;
    if (!agents.length || agents.length > Number(count[1]) || !agents.every(row => SUBAGENT_ROW.test(row.trim())))
        return null;
    return [below.at(-2)!, last.replace(SUBAGENT_SUFFIX, "")];
}
function greyAfter(ansi: string, row: number, column: number): boolean {
    let grey = false, y = 0, x = 0, found = false;
    for (let i = 0; i < ansi.length;) {
        const sgr = ansi.slice(i).match(/^\x1b\[([0-9;]*)m/);
        if (sgr) {
            const codes = (sgr[1] || "0").split(";").map(Number);
            for (let k = 0; k < codes.length; k++) {
                if (codes[k] === 0 || codes[k] === 39)
                    grey = false;
                else if (codes[k] === 38) {
                    grey = codes[k + 1] === 5 && codes[k + 2] === 8;
                    k += codes[k + 1] === 2 ? 4 : 2;
                }
                else if (codes[k] === 90)
                    grey = true;
                else if (codes[k] === 48 || codes[k] === 58)
                    k += codes[k + 1] === 2 ? 4 : 2;
                else if (codes[k] >= 30 && codes[k] <= 37 || codes[k] >= 90 && codes[k] <= 97)
                    grey = false;
            }
            i += sgr[0].length;
            continue;
        }
        const ch = ansi[i++];
        if (ch === "\n") {
            y++;
            x = 0;
            if (y > row)
                break;
            continue;
        }
        if (y === row && x >= column && ch.trim()) {
            if (!grey)
                return false;
            found = true;
        }
        x++;
    }
    return found;
}
const TRUST_YES = "Yes, I trust this folder", TRUST_NO = "No, exit";
export function googleTrustFolders(cwd: string): string[] {
    const out = [path.resolve(cwd)];
    try {
        out.push(fs.realpathSync(cwd));
    }
    catch { }
    return [...new Set(out)];
}
export function googleTrustDialog(screen: string, folders: string[]): {
    yes: number;
    selected: number;
} | null {
    const rows = screen.split("\n").map(row => row.trim().replace(/\s+/g, " "));
    const at = rows.indexOf("Accessing workspace:");
    if (at < 0 || rows.lastIndexOf("Accessing workspace:") !== at)
        return null;
    const body = rows.slice(at).filter(row => row);
    if (body.length !== 7 && body.length !== 8)
        return null;
    const [, shown, question, explain, first, second, hint, footer] = body;
    if (!folders.includes(shown) || question !== "Do you trust the contents of this project?" ||
        explain !== "Antigravity CLI requires permission to read, edit, and execute files here." ||
        hint !== "↑/↓ Navigate · enter Confirm")
        return null;
    if (footer !== undefined && !/^(?:plan|auto) · [^·]+ · [a-z]+$/.test(footer))
        return null;
    const options = [first, second].map(row => { const m = /^(> )?(.*)$/.exec(row)!; return { selected: !!m[1], label: m[2] }; });
    if (options.filter(o => o.selected).length !== 1 || new Set(options.map(o => o.label)).size !== 2 ||
        !options.every(o => o.label === TRUST_YES || o.label === TRUST_NO))
        return null;
    return { yes: options.findIndex(o => o.label === TRUST_YES), selected: options.findIndex(o => o.selected) };
}
