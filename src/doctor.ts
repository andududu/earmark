import { hookHubMismatch, hubConnectionLines } from "./hub-transport.js";
import { may } from "./outbound.js";
import { harnessProfileHome } from "./harness-profile.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { macPtyCount } from "./pane-pressure.js";
import { findBin } from "./bin.js";
import { breakdownText } from "./disk-breakdown.js";
import { CONFIG_PATH, DB_PATH, EARMARK_DIR, SPOOL_DIR } from "./config.js";
import { openDb } from "./db.js";
import { hookCurlConfig, claudeConfigDirs, claudeHookRegistered, strayHookSettings } from "./ledger-install.js";
import { menuProcesses } from "./menu-install.js";
import type { EarmarkConfig } from "./types.js";

import { VERSION } from "./version.js";
import { GOG_SECTION, gogDoctorLines } from "./gog-accounts.js";
import { agentApprovalPolicy, approvalPolicyLines } from "./launch-policy.js";
import { privateDataProblems } from "./private-data.js";
export type State = "ok" | "fail" | "warn" | "info";
export interface Line {
    state: State;
    text: string;
}
const MARK: Record<State, string> = { ok: "✓", fail: "✗", warn: "!", info: "·" };
export interface PathFacts {
    mode: number;
    uid: number;
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
}
export function permissionProblem(facts: PathFacts, expect: "file" | "directory", owner: number): string | null {
    if (facts.isSymbolicLink)
        return "is a symbolic link, so its mode proves nothing about the target";
    if (expect === "file" && !facts.isFile)
        return "is not a regular file";
    if (expect === "directory" && !facts.isDirectory)
        return "is not a directory";
    if (facts.uid !== owner)
        return `is owned by uid ${facts.uid}, not this user`;
    const mode = facts.mode & 0o7777;
    const shared = mode & 0o077;
    if (shared) {
        const who: string[] = [];
        if (mode & 0o040)
            who.push("group read");
        if (mode & 0o020)
            who.push("group write");
        if (mode & 0o004)
            who.push("other read");
        if (mode & 0o002)
            who.push("other write");
        const rest = shared & ~0o066;
        if (rest)
            who.push("group/other execute");
        return `mode ${mode.toString(8).padStart(4, "0")} grants ${who.join(", ")}`;
    }
    if (expect === "directory" && !(mode & 0o100))
        return `mode ${mode.toString(8).padStart(4, "0")} leaves the directory unusable by its owner`;
    return null;
}
export interface DoctorReport {
    machine: string;
    role: string;
    version: string;
    sections: {
        title: string;
        lines: Line[];
    }[];
    failed: number;
    warned: number;
}
export const DISK_WARN_PERCENT = 80;
export function diskLine({ bsize, blocks, bfree, bavail }: {
    bsize: number;
    blocks: number;
    bfree: number;
    bavail: number;
}): {
    state: State;
    text: string;
} {
    const used = blocks - bfree, gb = (n: number) => `${Math.round((n * bsize) / 1024 ** 3)} GB`;
    const percent = used + bavail > 0 ? Math.ceil((used / (used + bavail)) * 100 - 1e-9) : 0;
    const text = `${percent}% full, ${gb(bavail)} free`;
    return percent >= DISK_WARN_PERCENT
        ? { state: "warn", text: `${text}: find what is taking the room with du -xhd1 ~ | sort -rh | head, then clear what is stale` }
        : { state: "ok", text };
}
export function diskReport(stat: Parameters<typeof diskLine>[0], home: string, now = Date.now(), refresh?: (home: string) => boolean): {
    state: State;
    text: string;
} {
    const line = diskLine(stat);
    return line.state === "warn" ? { state: line.state, text: `${line.text}. ${breakdownText(home, now, refresh)}` } : line;
}
export function ptyPressureLine(processes: string, devices: string[], maximum: number): Line {
    const orphans = processes.split("\n").filter(row => /^\s*1\s+-(?:zsh|bash)\s*$/.test(row)).length;
    const used = macPtyCount(devices);
    const text = `${orphans} orphan login shells; ${used}/${maximum} PTYs in use`;
    return orphans > 50 || used > maximum * 0.8
        ? { state: "warn", text: `Earmark detected high terminal use: ${text} — inspect before signalling any PID: ps -A -o pid=,ppid=,tty=,comm= | awk '$2==1 && ($4=="-zsh" || $4=="-bash")'` }
        : { state: "ok", text };
}
export const CURSOR_LAG_BYTES = 50 * 1024 * 1024;
export const CURSOR_LAG_MS = 6 * 3600000;
export function cursorLagLines(db: {
    prepare(sql: string): {
        all(...args: unknown[]): unknown[];
    };
}, role: string, stat: (file: string) => {
    size: number;
    mtimeMs: number;
} | null = (file) => {
    try {
        const st = fs.statSync(file);
        return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    }
    catch {
        return null;
    }
}): Line[] {
    const rows = db.prepare(`SELECT c.file, c.offset, c.updated_at FROM cursors c
    WHERE NOT EXISTS (SELECT 1 FROM ignored_files i WHERE i.file=c.file)`).all() as {
        file: string;
        offset: number;
        updated_at: string | null;
    }[];
    const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
    const behind: {
        file: string;
        text: string;
        bytes: number;
    }[] = [];
    for (const row of rows) {
        const st = stat(row.file);
        if (!st || row.offset >= st.size)
            continue;
        const bytes = st.size - row.offset, updated = row.updated_at ? Date.parse(row.updated_at) : NaN;
        const lag = Number.isFinite(updated) ? st.mtimeMs - updated : Infinity;
        if (bytes < CURSOR_LAG_BYTES && !(lag > CURSOR_LAG_MS))
            continue;
        const hours = Number.isFinite(lag) ? `${Math.max(0, lag / 3600000).toFixed(1)} h` : "unknown time";
        behind.push({ file: row.file, bytes, text: `${row.file}: cursor ${mb(row.offset)} of ${mb(st.size)} (${mb(bytes)}, ${hours} behind its last write)` });
    }
    if (!behind.length)
        return [{ state: "ok", text: `${rows.length} collector cursor(s), none far behind its file` }];
    const log = role === "hub" ? "journalctl --user -u earmark | grep -E 'usage cursor|catching up'" : "grep -E 'usage cursor|catching up' ~/.earmark/earmark.log";
    const fix = `the collector should catch up by itself within a few passes; if it does not move, read why: ${log}`;
    behind.sort((a, b) => b.bytes - a.bytes);
    return [...behind.slice(0, 5).map(b => ({ state: "warn" as const, text: `${b.text} — ${fix}` })),
        ...(behind.length > 5 ? [{ state: "warn" as const, text: `${behind.length - 5} more cursor(s) far behind — ${fix}` }] : [])];
}
export async function runDoctor(cfg: EarmarkConfig): Promise<boolean> {
    const report = await collectDoctor(cfg);
    console.log(`earmark doctor — ${report.machine} (${report.role}) · ${report.version}\n`);
    for (const { title, lines } of report.sections) {
        console.log(title);
        for (const l of lines)
            console.log(`  ${MARK[l.state]} ${l.text}`);
    }
    const { failed, warned } = report;
    console.log(`\n${failed === 0 ? (warned === 0 ? "all checks passed" : `healthy with ${warned} warning(s)`) : `${failed} problem(s), ${warned} warning(s)`}`);
    return failed === 0;
}
export async function collectDoctor(cfg: EarmarkConfig): Promise<DoctorReport> {
    const sections: Array<[
        string,
        Line[]
    ]> = [];
    const sect = (title: string): ((state: State, text: string) => void) => {
        const lines: Line[] = [];
        sections.push([title, lines]);
        return (state, text) => lines.push({ state, text });
    };
    const home = os.homedir();
    {
        const add = sect("private data permissions");
        const problems = privateDataProblems(EARMARK_DIR);
        for (const problem of problems)
            add("warn", `${problem.path} ${problem.problem} — restart Earmark to tighten known owned data; inspect links and ownership manually`);
        if (!problems.length)
            add("ok", "known Earmark data is private to this account");
    }
    {
        const add = sect("agent approval policy");
        const policy = agentApprovalPolicy();
        for (const [index, line] of approvalPolicyLines(policy).entries())
            add(index < 2 ? "info" : "warn", line);
    }
    {
        const add = sect("disk");
        try {
            const line = diskReport(fs.statfsSync(home), home);
            add(line.state, line.text);
        }
        catch (e) {
            add("warn", `could not read free space: ${e instanceof Error ? e.message : e} — check by hand with: df -h ~`);
        }
    }
    if (process.platform === "darwin") {
        const { notificationWatch } = await import("./mac-notification.js");
        const notification = await notificationWatch.doctor();
        sect("macOS notifications")(notification.state, notification.text);
        const add = sect("PTY capacity");
        try {
            const options = { encoding: "utf8" as const, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] as [
                    "ignore",
                    "pipe",
                    "pipe"
                ] };
            const processes = execFileSync("/bin/ps", ["-A", "-o", "ppid=,comm="], options);
            const maximum = Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.tty.ptmx_max"], options).trim());
            if (!Number.isSafeInteger(maximum) || maximum <= 0)
                throw new Error("invalid kern.tty.ptmx_max");
            const line = ptyPressureLine(processes, fs.readdirSync("/dev"), maximum);
            add(line.state, line.text);
        }
        catch {
            add("warn", "could not read PTY capacity — inspect with: sysctl kern.tty.ptmx_max; ps -A -o ppid=,tty=,comm=");
        }
    }
    
    {
        const add = sect("install");
        add("ok", `version ${VERSION} · node ${process.version}`);
        const rp = path.join(EARMARK_DIR, "repo-path");
        if (fs.existsSync(rp)) {
            const repo = fs.readFileSync(rp, "utf8").trim();
            const repoOk = fs.existsSync(path.join(repo, "package.json"));
            add(repoOk ? "ok" : "fail", `repo-path → ${repo}${repoOk ? "" : " — checkout record does not name a usable checkout; restore the existing installation record from private backup (docs/setup.md#recover-an-existing-installation)"}`);
        }
        else {
            add("warn", "no ~/.earmark/repo-path record; ordinary snapshot commands leave it unchanged (docs/setup.md#recover-an-existing-installation)");
        }
    }
    {
        const add = sect("config");
        if (!fs.existsSync(CONFIG_PATH))
            add("fail", `${CONFIG_PATH} missing — restore the existing private configuration; use docs/setup.md for a separate fresh installation, not to replace working settings`);
        else {
            const mode = fs.statSync(CONFIG_PATH).mode & 0o777;
            add(mode === 0o600 ? "ok" : "warn", `${CONFIG_PATH} (mode ${mode.toString(8)}${mode === 0o600 ? "" : " — should be 600: chmod 600 " + CONFIG_PATH})`);
            add("info", `role ${cfg.role} · machine ${cfg.machineName}`);
            if (cfg.role === "agent" && !cfg.hub.token)
                add("fail", "no hub.token — mint one on the hub: earmark token new <name> --hub https://<hub-host>");
        }
    }
    {
        const add = sect("database");
        try {
            const db = openDb();
            if (cfg.role === "hub") {
                const n = (q: string) => (db.prepare(q).get() as {
                    n: number;
                }).n;
                add("ok", `${DB_PATH}: ${n("SELECT COUNT(*) n FROM sessions")} sessions · ${n("SELECT COUNT(*) n FROM events")} events`);
                const machines = db.prepare("SELECT name, last_seen FROM machines WHERE token_hash IS NOT NULL").all() as {
                    name: string;
                    last_seen: string | null;
                }[];
                for (const m of machines) {
                    const age = m.last_seen ? Date.now() - new Date(m.last_seen).getTime() : Infinity;
                    add(age < 3600000 ? "ok" : "warn", `machine ${m.name}: last seen ${m.last_seen ? `${Math.round(age / 60000)}m ago` : "never"}${age < 3600000 ? "" : " — inspect that device's local Earmark log"}`);
                }
            }
            else {
                const n = (db.prepare("SELECT COUNT(*) n FROM cursors").get() as {
                    n: number;
                }).n;
                add("ok", `${DB_PATH}: ${n} collector cursor(s)`);
            }
            try {
                for (const line of cursorLagLines(db, cfg.role))
                    add(line.state, line.text);
            }
            catch (e) {
                add("warn", `could not check collector cursors: ${e instanceof Error ? e.message : e} — inspect the local Earmark logs and database`);
            }
            db.close();
        }
        catch (e) {
            add("fail", `cannot open ${DB_PATH}: ${e instanceof Error ? e.message : e} — check its path and permissions (owner only, mode 600), free disk space, and that nothing else has it locked; on the hub: journalctl --user -u earmark`);
        }
    }
    if (cfg.role === "hub") {
        const add = sect("vault storage");
        const stopped = "with the daemon stopped: chmod 600";
        const owner = typeof process.getuid === "function" ? process.getuid() : -1;
        const facts = (target: string): PathFacts => {
            const stat = fs.lstatSync(target);
            return { mode: stat.mode, uid: stat.uid, isFile: stat.isFile(), isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() };
        };
        for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
            if (!fs.existsSync(file))
                continue;
            const problem = permissionProblem(facts(file), "file", owner);
            add(problem ? "warn" : "ok", `${path.basename(file)}${problem ? ` ${problem}; ${stopped} ${file}` : " is private to this user"}`);
        }
        const dirProblem = permissionProblem(facts(EARMARK_DIR), "directory", owner);
        add(dirProblem ? "warn" : "ok", `${EARMARK_DIR}${dirProblem ? ` ${dirProblem} — should be 700: chmod 700 ${EARMARK_DIR}` : " is private to this user"}`);
        try {
            const db = openDb();
            const present = (db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='vault_key_state'").get() as {
                n: number;
            }).n > 0;
            if (!present)
                add("info", "no vault key enrolled on this host — attended setup: earmark vault bootstrap");
            else {
                const row = db.prepare("SELECT provider, keychain, bootstrapped_at FROM vault_key_state WHERE id=1").get() as {
                    provider: string;
                    keychain: string | null;
                    bootstrapped_at: string;
                } | undefined;
                if (!row)
                    add("info", "no vault key enrolled on this host — attended setup: earmark vault bootstrap");
                else {
                    add("ok", `vault key enrolled ${row.bootstrapped_at} · provider ${row.provider} · keychain ${row.keychain ?? "unrecorded"}`);
                    if (row.keychain === "file")
                        add("warn", "legacy file keychain: the key is in ~/Library/Keychains/login.keychain-db, which whole-disk and Time Machine backups do copy (encrypted under the login password). See docs/privacy.md#credentials-and-the-vault");
                }
            }
            db.close();
        }
        catch (e) {
            add("warn", `cannot read vault key state: ${e instanceof Error ? e.message : e} — see docs/privacy.md#credentials-and-the-vault`);
        }
    }
    if (process.platform === "linux") {
        const add = sect("daemon");
        try {
            const state = execFileSync("systemctl", ["--user", "is-active", "earmark"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
            add("ok", `systemd user unit earmark ${state}`);
        }
        catch (e) {
            const state = String((e as {
                stdout?: string;
            }).stdout ?? "").trim() || "unknown";
            add("fail", `systemd user unit earmark is ${state} — systemctl --user status earmark; journalctl --user -u earmark`);
        }
        if (cfg.role !== "agent") {
            try {
                execFileSync("systemctl", ["--user", "is-active", "--quiet", "earmark.socket"], { stdio: "ignore" });
                add("ok", "earmark.socket holds the hub port across restarts");
            }
            catch {
                add("warn", "hub port is not held by systemd: every restart refuses connections — run: earmark hub-sockets install && systemctl --user restart earmark");
            }
        }
    }
    else {
        const add = sect("daemon");
        const plist = path.join(home, "Library", "LaunchAgents", "dev.earmark.daemon.plist");
        if (!fs.existsSync(plist))
            add("fail", `no launchd plist — run: earmark install-daemon`);
        else {
            add("ok", `plist ${plist}`);
            try {
                const out = execFileSync("launchctl", ["list"], { encoding: "utf8" });
                const line = out.split("\n").find((l) => l.includes("dev.earmark.daemon"));
                const pid = line?.trim().split(/\s+/)[0];
                if (pid && pid !== "-")
                    add("ok", `daemon running (pid ${pid})`);
                else
                    add("fail", `daemon loaded but not running — launchctl load -w ${plist}; check logs`);
            }
            catch {
                add("warn", "could not query launchctl — check by hand with: launchctl list | grep earmark, from a normal login session");
            }
        }
    }
    {
        const add = sect(cfg.role === "hub" ? "hub" : "hub connection");
        for (const line of await hubConnectionLines(cfg))
            add(line.state, line.text);
        const backlog = fs.existsSync(SPOOL_DIR) ? fs.readdirSync(SPOOL_DIR).length : 0;
        add(backlog === 0 ? "ok" : "warn", backlog === 0 ? "no spooled batches" : `${backlog} spooled batch(es) waiting for the hub — see docs/device-spool.md (this counts every file, including .corrupt and .next)`);
    }
    {
        const add = sect("ledger hooks");
        const hook = path.join(EARMARK_DIR, "ledger-hook.sh");
        if (!fs.existsSync(hook))
            add("fail", "no ledger-hook.sh — run: earmark ledger install");
        else {
            const body = fs.readFileSync(hook, "utf8");
            const execOk = (fs.statSync(hook).mode & 0o100) !== 0;
            add(execOk ? "ok" : "fail", `${hook}${execOk ? "" : " is not executable — chmod 700 it or re-run earmark ledger install"}`);
            if (cfg.hub.token) {
                const curlrc = path.join(EARMARK_DIR, "ledger-hook.curlrc");
                const auth = fs.existsSync(curlrc) ? { text: fs.readFileSync(curlrc, "utf8"), mode: fs.statSync(curlrc).mode } : null;
                const [level, text] = hookTokenLine(body, auth, cfg.hub.token);
                add(level, text);
            }
            const mismatch = hookHubMismatch(cfg, body);
            if (mismatch)
                add(mismatch.state, mismatch.text);
        }
        for (const [level, text] of claudeHookLines(home))
            add(level, text);
        let strays: {
            dir: string;
            only: boolean;
        }[] = [];
        try {
            strays = strayHookSettings(home);
        }
        catch (e) {
            add("warn", `could not check ~/.claude-* folders for a stray ledger hook: ${e instanceof Error ? e.message : e}`);
        }
        for (const { dir, only } of strays) {
            const shown = "~" + dir.slice(home.length);
            add("warn", only
                ? `ledger hook in non-Claude dir ${shown}; its settings.json holds nothing else — remove that settings.json if earmark created it (keep a backup)`
                : `ledger hook in non-Claude dir ${shown}; its settings.json also holds other settings — remove only the ledger-hook.sh UserPromptSubmit entry, not the file`);
        }
        const codexHooks = path.join(home, ".codex", "hooks.json"), codexToml = path.join(home, ".codex", "config.toml");
        if (fs.existsSync(path.join(home, ".codex"))) {
            const read = (f: string) => { try {
                return fs.readFileSync(f, "utf8");
            }
            catch {
                return null;
            } };
            const state = codexHookState(read(codexHooks), read(codexToml), codexHooks);
            const [level, text] = codexHookLine(state);
            add(level, text);
            const fallback = /^project_doc_fallback_filenames\s*=\s*\[([^\]\n]*)\]/m.exec(read(codexToml) ?? "");
            if (!fallback || !/"CLAUDE\.md"/.test(fallback[1]))
                add("warn", "Codex does not read a repo's CLAUDE.md (project_doc_fallback_filenames), so Codex agents miss project rules that Claude agents see — run: earmark ledger docs");
        }
        else {
            add("info", "no ~/.codex here (no Codex on this machine?)");
        }
        for (const f of [path.join(home, ".claude", "CLAUDE.md"), path.join(home, ".codex", "AGENTS.md")]) {
            const present = fs.existsSync(f) && fs.readFileSync(f, "utf8").includes("<!-- earmark-ledger:start -->");
            add(present ? "ok" : "warn", `${f.replace(home, "~")} ledger docs block ${present ? "present" : "missing — earmark ledger install writes it"}`);
        }
    }
    {
        const add = sect("sources");
        const src = (p: string, label: string) => {
            const full = path.isAbsolute(p) ? p : path.join(home, p);
            add("info", `${label}: ${fs.existsSync(full) ? "present" : "not found (fine if unused)"}`);
        };
        src(path.join(harnessProfileHome("claude-code", home), "projects"), "Claude Code logs");
        src(path.join(harnessProfileHome("codex", home), "sessions"), "Codex rollouts");
        src(".openclaw/agents", "OpenClaw agents");
        src(".local/share/opencode", "OpenCode data");
        src(".gemini/antigravity-cli/brain", "Antigravity CLI transcripts");
    }
    {
        const add = sect("tmux");
        const tmuxBin = findBin("tmux");
        try {
            if (!tmuxBin)
                throw new Error("absent");
            const v = execFileSync(tmuxBin, ["-V"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
            try {
                const panes = execFileSync(tmuxBin, ["list-panes", "-a"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
                    .trim()
                    .split("\n")
                    .filter(Boolean).length;
                add("ok", `${v} · ${panes} pane(s) — session→pane mapping active`);
            }
            catch {
                add("info", `${v} · no server running (fine if nothing runs in tmux right now)`);
            }
        }
        catch {
            add("info", "tmux not installed — jump-in falls back to resume commands");
        }
    }
    if (process.platform === "darwin") {
        const add = sect("menubar");
        const bin = path.join(EARMARK_DIR, "EarmarkMenuBar");
        const plist = path.join(home, "Library", "LaunchAgents", "dev.earmark.menubar.plist");
        if (!fs.existsSync(bin))
            add("info", "desktop companion not included in this source preview");
        else {
            add(fs.existsSync(plist) ? "ok" : "warn", `binary present${fs.existsSync(plist) ? " + launchd plist" : ", but no launchd plist; companion installation is unavailable in this preview"}`);
            try {
                const running = menuProcesses(bin).length;
                if (running === 1)
                    add("ok", "menubar app running");
                else if (running > 1)
                    add("warn", `${running} menubar apps running; inspect their local startup entries`);
                else
                    add("warn", "menubar app not running; companion installation is unavailable in this preview");
            }
            catch {
                add("warn", "menubar process list unavailable — check Activity Monitor for EarmarkMenuBar");
            }
        }
    }
    if (cfg.role === "hub") {
        const add = sect("hub services");
        const bdir = path.join(EARMARK_DIR, "backups");
        if (fs.existsSync(bdir)) {
            const newest = fs
                .readdirSync(bdir)
                .map((f) => fs.statSync(path.join(bdir, f)).mtimeMs)
                .sort((a, b) => b - a)[0];
            const age = newest ? (Date.now() - newest) / 3600000 : Infinity;
            add(age < 48 ? "ok" : "warn", newest ? `latest backup ${age.toFixed(0)}h ago${age < 48 ? "" : " — run: earmark backup; check the hub log for backup errors"}` : "backups dir empty — run: earmark backup; check the hub log for backup errors");
        }
        else
            add("warn", "no backups yet (daily backup runs while the hub is up) — run: earmark backup to take one now");
        const modelAllowed = may("classifier", cfg);
        add("ok", modelAllowed ? "classifier model calls opted in; credential readiness is checked when used" : "classifier model calls off; opt in with a named provider, enabled/allowLlm true, and outbound service/use/credential-source choices (docs/outbound-services.md)");
    }
    if (cfg.deviceChecks?.googleAccounts?.enabled === true) {
        const gog = await gogDoctorLines(true);
        if (gog) {
            const add = sect(GOG_SECTION);
            for (const [state, text] of gog)
                add(state, text);
        }
    }
    const lines = sections.flatMap(([, l]) => l);
    return { machine: cfg.machineName, role: cfg.role, version: VERSION,
        sections: sections.map(([title, l]) => ({ title, lines: l })),
        failed: lines.filter((l) => l.state === "fail").length, warned: lines.filter((l) => l.state === "warn").length };
}
export function claudeHookLines(home: string): [
    State,
    string
][] {
    const dirs = claudeConfigDirs(home);
    if (!dirs.length)
        return [["warn", "no Claude config dir (~/.claude) — if Claude Code is used on this machine run: earmark ledger install; otherwise ignore this"]];
    return dirs.map(dir => {
        const shown = dir.startsWith(home + path.sep) ? "~" + dir.slice(home.length) : dir;
        const settings = path.join(dir, "settings.json");
        let parsed: unknown;
        try {
            parsed = JSON.parse(fs.readFileSync(settings, "utf8"));
        }
        catch {
            return ["warn", `${shown}/settings.json missing or unparseable — if Claude sessions use ${shown}, run: earmark ledger install; otherwise ignore this`] as [
                State,
                string
            ];
        }
        return claudeHookRegistered(parsed)
            ? ["ok", `Claude Code UserPromptSubmit hook registered in ${shown}`] as [
                State,
                string
            ]
            : ["fail", `hook NOT in ${shown}/settings.json, so Claude sessions using ${shown} get no prompt-time inbox — run: earmark ledger install`] as [
                State,
                string
            ];
    });
}
export function hookTokenLine(hook: string, curlrc: {
    text: string;
    mode: number;
} | null, token: string): [
    State,
    string
] {
    if (!hook.includes("ledger-hook.curlrc"))
        return hook.includes(token)
            ? ["warn", "hook holds the token in its script text (old layout) — re-run: earmark ledger install"]
            : ["fail", "hook has a STALE token baked in — re-run: earmark ledger install"];
    if (!curlrc)
        return ["fail", "hook reads ~/.earmark/ledger-hook.curlrc, which is missing — re-run: earmark ledger install"];
    if (curlrc.text !== hookCurlConfig(token))
        return ["fail", "ledger-hook.curlrc has a STALE token — re-run: earmark ledger install"];
    if (curlrc.mode & 0o077)
        return ["fail", `ledger-hook.curlrc is readable by others (mode ${(curlrc.mode & 0o777).toString(8)}) — chmod 600 it`];
    return ["ok", "hook token in ledger-hook.curlrc (0600)"];
}
export type CodexHookState = {
    registered: boolean;
    key: string | null;
    trusted: boolean;
    enabled: boolean | null;
    unreadable?: boolean;
};
export function codexHookState(hooksJson: string | null, configToml: string | null, hooksPath: string): CodexHookState {
    let groups: any[] = [];
    try {
        groups = hooksJson ? JSON.parse(hooksJson)?.hooks?.UserPromptSubmit ?? [] : [];
    }
    catch {
        return { registered: false, key: null, trusted: false, enabled: null, unreadable: true };
    }
    let key: string | null = null;
    groups.forEach((g, gi) => (Array.isArray(g?.hooks) ? g.hooks : []).forEach((h: any, hi: number) => {
        if (!key && typeof h?.command === "string" && h.command.includes("ledger-hook.sh"))
            key = `${hooksPath}:user_prompt_submit:${gi}:${hi}`;
    }));
    if (!key)
        return { registered: false, key: null, trusted: false, enabled: null };
    const lines = (configToml ?? "").split("\n");
    const header = `[hooks.state.${JSON.stringify(key)}]`;
    const start = lines.findIndex((l) => l.trim() === header);
    if (start < 0)
        return { registered: true, key, trusted: false, enabled: null };
    let trusted = false, enabled: boolean | null = null;
    for (const line of lines.slice(start + 1)) {
        const t = line.trim();
        if (t.startsWith("["))
            break;
        if (/^trusted_hash\s*=\s*"sha256:[0-9a-f]{64}"/.test(t))
            trusted = true;
        const on = /^enabled\s*=\s*(true|false)\b/.exec(t);
        if (on)
            enabled = on[1] === "true";
    }
    return { registered: true, key, trusted, enabled };
}
export function codexHookLine(s: CodexHookState): [
    State,
    string
] {
    if (s.unreadable)
        return ["warn", "~/.codex/hooks.json is unparseable — re-run: earmark ledger install"];
    if (!s.registered)
        return ["fail", "hook NOT in ~/.codex/hooks.json — run: earmark ledger install, then /hooks in a Codex session to trust it"];
    if (!s.trusted)
        return ["fail", "Codex UserPromptSubmit hook registered but NOT trusted, so Codex skips it silently — open a Codex session on this machine and run /hooks to trust it"];
    if (s.enabled === false)
        return ["fail", "Codex UserPromptSubmit hook is trusted but DISABLED (enabled = false in ~/.codex/config.toml), so Codex agents get no fleet mail — enable it with /hooks in a Codex session"];
    return ["ok", "Codex UserPromptSubmit hook registered and trusted"];
}
