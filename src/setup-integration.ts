import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EARMARK_DIR } from "./config.js";
import { claudeConfigDirs, claudeHookRegistered, IntegrationWriteRefused, ledgerInstall, withClaudeMdFallback } from "./ledger-install.js";
import type { EarmarkConfig } from "./types.js";
const BACKUP = path.join(EARMARK_DIR, "setup-integration.json");
type Snapshot = {
    file: string;
    before: string | null;
    mode: number;
    after?: string | null;
    installed?: string | null;
    intended?: string | null;
    ownedMarkers?: string[];
};
const bytes = (file: string) => fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : null;
const digest = (value: string | null) => value === null ? null : createHash("sha256").update(value).digest("hex");
export const hasSetupIntegrationBackup = () => fs.existsSync(BACKUP);
function writeJournal(snapshots: Snapshot[]): void {
    const tmp = `${BACKUP}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshots), { mode: 0o600, flag: "wx" });
    try {
        fs.renameSync(tmp, BACKUP);
    }
    finally {
        fs.rmSync(tmp, { force: true });
    }
}
function rememberOwned(item: Snapshot, text: string | null): void {
    delete item.installed;
    delete item.ownedMarkers;
    if (text === null)
        return;
    if (/(?:CLAUDE|AGENTS)\.md$/.test(item.file)) {
        const before = item.before === null ? "" : Buffer.from(item.before, "base64").toString("utf8");
        item.ownedMarkers = [];
        const blocks: string[] = [];
        for (const marker of ["earmark-ledger", "writing-to-siteowner"]) {
            const re = new RegExp(`<!-- ${marker}:start -->[\\s\\S]*?<!-- ${marker}:end -->`, "g");
            const prior = before.match(re) ?? [], next = text.match(re) ?? [];
            if (JSON.stringify(prior) === JSON.stringify(next))
                continue;
            item.ownedMarkers.push(marker);
            blocks.push(...next);
        }
        item.installed = Buffer.from(blocks.join("\n")).toString("base64");
    }
    else if (/(?:settings|hooks)\.json$/.test(item.file)) {
        const hooks = JSON.parse(text)?.hooks?.UserPromptSubmit ?? [];
        const own = hooks.filter((entry: any) => entry?.hooks?.some((hook: any) => hook?.command === path.join(EARMARK_DIR, "ledger-hook.sh")));
        item.installed = Buffer.from(JSON.stringify({ hooks: { UserPromptSubmit: own } })).toString("base64");
    }
}
function noLinks(files: string[]): void {
    const home = os.homedir();
    for (const file of files) {
        for (let p = file; p !== path.dirname(home) && p !== path.dirname(p); p = path.dirname(p)) {
            try {
                if (fs.lstatSync(p).isSymbolicLink())
                    throw new Error("Integration settings contain a symbolic link; no settings were changed.");
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
            }
            if (p === home)
                break;
        }
    }
}
export function installSetupIntegration(cfg: EarmarkConfig): void {
    const home = os.homedir();
    const files = [
        ...claudeConfigDirs(home).flatMap(dir => [path.join(dir, "settings.json"), path.join(dir, "settings.json.bak")]),
        ...[".claude/CLAUDE.md", ".claude/settings.json", ".claude/settings.json.bak", ".codex/AGENTS.md", ".codex/hooks.json", ".codex/hooks.json.bak", ".codex/config.toml", ".codex/config.toml.bak",
            ".earmark/ledger-hook.sh", ".earmark/ledger-hook.curlrc", ".earmark/codex-notify.sh"].map(file => path.join(home, file)),
    ];
    noLinks([...files, BACKUP]);
    const saved = hasSetupIntegrationBackup();
    const snapshots: Snapshot[] = saved ? JSON.parse(fs.readFileSync(BACKUP, "utf8")) :
        [...new Set(files)].map(file => ({ file, before: bytes(file), mode: fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600 }));
    if (saved && snapshots.every(item => item.after !== undefined)) {
        if (snapshots.some(item => digest(bytes(item.file)) !== item.after))
            throw new Error("Integration settings changed since setup; restore the setup backup before retrying.");
        return;
    }
    if (saved) {
        undoSetupIntegration();
        return installSetupIntegration(cfg);
    }
    writeJournal(snapshots);
    ledgerInstall(cfg, { beforeWrite(file, text) {
            try {
                const item = snapshots.find(snapshot => snapshot.file === file);
                if (!item)
                    throw new Error("Integration tried to change an unrecorded file.");
                const current = bytes(file);
                if (item.intended === undefined) {
                    if (current !== item.before)
                        throw new Error("An integration file changed during setup; use setup --undo-integration before retrying.");
                }
                else if (digest(current) !== item.intended && current !== item.before) {
                    throw new Error("An integration file changed during setup; use setup --undo-integration before retrying.");
                }
                item.intended = digest(text === null ? null : Buffer.from(text).toString("base64"));
                rememberOwned(item, text);
                writeJournal(snapshots);
            }
            catch (error) {
                throw new IntegrationWriteRefused((error as Error).message);
            }
        } });
    try {
        const guidance = [".claude/CLAUDE.md", ".codex/AGENTS.md"].every(file => fs.readFileSync(path.join(home, file), "utf8").includes("<!-- earmark-ledger:start -->"));
        const hooks = [path.join(home, ".codex/hooks.json"), ...claudeConfigDirs(home).map(dir => path.join(dir, "settings.json"))]
            .filter(file => fs.existsSync(file)).every(file => claudeHookRegistered(JSON.parse(fs.readFileSync(file, "utf8"))));
        if (!guidance || !hooks || !fs.existsSync(path.join(home, ".codex/hooks.json")) ||
            !fs.existsSync(path.join(EARMARK_DIR, "ledger-hook.sh")) || !fs.existsSync(path.join(EARMARK_DIR, "ledger-hook.curlrc")))
            throw new Error("incomplete");
    }
    catch {
        throw new Error("Integration is incomplete; use setup --undo-integration and review any files it leaves unchanged before retrying.");
    }
    for (const item of snapshots) {
        if (item.intended === undefined) {
            item.before = bytes(item.file);
            item.intended = digest(item.before);
        }
        item.after = item.intended;
    }
    writeJournal(snapshots);
}
export function undoSetupIntegration(): void {
    if (!fs.existsSync(BACKUP))
        throw new Error("There is no setup integration backup to restore.");
    const snapshots = JSON.parse(fs.readFileSync(BACKUP, "utf8")) as Snapshot[];
    noLinks([...snapshots.map(item => item.file), BACKUP]);
    const uncertain: string[] = [];
    const changes = snapshots.map(item => {
        const current = bytes(item.file);
        if (item.intended !== undefined && digest(current) === item.intended)
            return { ...item, current, next: item.before, mode: item.mode };
        if (current === item.before)
            return { ...item, current, next: current, mode: item.mode };
        const leave = () => { uncertain.push(item.file); return { ...item, current, next: current, mode: fs.existsSync(item.file) ? fs.statSync(item.file).mode & 0o777 : item.mode }; };
        if (item.intended === undefined)
            return leave();
        const mode = fs.existsSync(item.file) ? fs.statSync(item.file).mode & 0o777 : item.mode;
        const text = current === null ? null : Buffer.from(current, "base64").toString("utf8");
        const before = item.before === null ? "" : Buffer.from(item.before, "base64").toString("utf8");
        const installed = item.installed == null ? "" : Buffer.from(item.installed, "base64").toString("utf8");
        let next = text;
        try {
            if (text !== null && /(?:settings|hooks)\.json$/.test(item.file))
                next = removeInboxHook(text, before, installed);
            else if (text !== null && /(?:CLAUDE|AGENTS)\.md$/.test(item.file))
                next = restoreKnownGuidance(text, before, installed, item.ownedMarkers ?? []);
            else if (text !== null && item.file.endsWith("config.toml"))
                next = undoFallback(text, before);
            else
                return leave();
        }
        catch {
            return leave();
        }
        if (item.before === null && (next === null || !next.trim() || next.trim() === "{}"))
            next = null;
        return { ...item, current, next: next === null ? null : Buffer.from(next).toString("base64"), mode };
    });
    for (const item of changes) {
        if (item.next === item.current)
            continue;
        if (bytes(item.file) !== item.current) {
            uncertain.push(item.file);
            continue;
        }
        if (item.next === null)
            fs.rmSync(item.file, { force: true });
        else {
            fs.writeFileSync(item.file, Buffer.from(item.next, "base64"), { mode: item.mode });
            fs.chmodSync(item.file, item.mode);
        }
    }
    if (uncertain.length)
        throw new Error(`Integration undo left files unchanged because their Earmark-owned changes are uncertain: ${uncertain.join(", ")}. The backup was kept for review. After reviewing these files, run setup --finish-integration-undo to archive the journal without changing them.`);
    fs.rmSync(BACKUP);
}
function restoreKnownGuidance(current: string, before: string, installed: string, markers: string[]): string {
    for (const marker of markers) {
        const pattern = new RegExp(`<!-- ${marker}:start -->[\\s\\S]*?<!-- ${marker}:end -->`, "g");
        const blocks = (value: string) => value.match(pattern) ?? [];
        const prior = blocks(before), owned = blocks(installed), now = blocks(current);
        if (JSON.stringify(prior) === JSON.stringify(owned))
            continue;
        if (!now.length && !current.includes(`<!-- ${marker}:`))
            continue;
        if (JSON.stringify(now) !== JSON.stringify(owned))
            throw new Error("Managed guidance changed.");
        current = current.replace(pattern, () => prior[0] ?? "");
    }
    return current;
}
export function finishSetupIntegrationUndo(): string {
    if (!fs.existsSync(BACKUP))
        throw new Error("There is no integration recovery journal to finish.");
    noLinks([BACKUP]);
    const archive = path.join(EARMARK_DIR, `setup-integration-reviewed-${randomUUID()}.json`);
    fs.copyFileSync(BACKUP, archive, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(archive, 0o600);
    fs.rmSync(BACKUP);
    return archive;
}
export function retargetSetupIntegration(oldUrl: string, newUrl: string): void {
    if (!fs.existsSync(BACKUP))
        throw new Error("The integration backup is missing. Restore setup-integration.json from your private backup before changing the local address.");
    const snapshots = JSON.parse(fs.readFileSync(BACKUP, "utf8")) as Snapshot[];
    noLinks([...snapshots.map(item => item.file), BACKUP]);
    for (const item of snapshots) {
        const current = bytes(item.file);
        if (current === null)
            continue;
        const text = Buffer.from(current, "base64").toString("utf8");
        const replace = (value: string) => value.replaceAll(oldUrl, newUrl);
        const next = /(?:CLAUDE|AGENTS)\.md$/.test(item.file)
            ? text.replace(/<!-- earmark-ledger:start -->[\s\S]*?<!-- earmark-ledger:end -->/, replace)
            : item.file === path.join(EARMARK_DIR, "ledger-hook.sh") ? replace(text) : text;
        if (next === text)
            continue;
        const unchanged = item.intended !== undefined && digest(current) === item.intended;
        fs.writeFileSync(item.file, next);
        if (unchanged)
            item.intended = digest(bytes(item.file));
        if (item.installed != null && /(?:CLAUDE|AGENTS)\.md$/.test(item.file)) {
            const known = Buffer.from(item.installed, "base64").toString("utf8");
            item.installed = Buffer.from(known.replace(/<!-- earmark-ledger:start -->[\s\S]*?<!-- earmark-ledger:end -->/, replace)).toString("base64");
        }
        if (item.after !== undefined && item.intended !== undefined)
            item.after = item.intended;
    }
    writeJournal(snapshots);
}
function removeInboxHook(text: string, before: string, installed: string): string {
    let current: any, previous: any;
    try {
        current = JSON.parse(text);
        previous = before ? JSON.parse(before) : {};
    }
    catch {
        throw new Error("A settings file is not valid JSON. Repair it, then run setup --undo-integration again; no files were changed.");
    }
    const prior = previous?.hooks?.UserPromptSubmit;
    if (JSON.stringify(prior ?? []).includes("ledger-hook.sh"))
        return text;
    const entries = current?.hooks?.UserPromptSubmit;
    if (!Array.isArray(entries))
        return text;
    const hook = path.join(EARMARK_DIR, "ledger-hook.sh");
    const owned = JSON.parse(installed)?.hooks?.UserPromptSubmit?.flatMap((entry: any) => entry?.hooks ?? [])
        .filter((item: any) => item?.command === hook) ?? [];
    for (const entry of entries)
        for (const item of entry?.hooks ?? [])
            if (item?.command === hook && !owned.some((known: any) => JSON.stringify(known) === JSON.stringify(item)))
                throw new Error("The managed hook was edited; leave this file for review.");
    for (const entry of entries) {
        if (!entry?.hooks?.some((item: any) => item?.command === hook))
            continue;
        const wrappers = JSON.parse(installed)?.hooks?.UserPromptSubmit ?? [];
        const { hooks: _hooks, ...wrapper } = entry;
        if (!wrappers.some((known: any) => {
            const { hooks: _knownHooks, ...priorWrapper } = known;
            return JSON.stringify(wrapper) === JSON.stringify(priorWrapper);
        }))
            throw new Error("The managed hook entry was edited; leave this file for review.");
    }
    current.hooks.UserPromptSubmit = entries.flatMap((entry: any) => {
        if (!Array.isArray(entry?.hooks))
            return [entry];
        if (!entry.hooks.some((item: any) => item?.command === hook))
            return [entry];
        const hooks = entry.hooks.filter((item: any) => item?.command !== hook);
        return hooks.length ? [{ ...entry, hooks }] : [];
    });
    if (!current.hooks.UserPromptSubmit.length && prior === undefined)
        delete current.hooks.UserPromptSubmit;
    if (!Object.keys(current.hooks).length && previous?.hooks === undefined)
        delete current.hooks;
    return JSON.stringify(current, null, 2) + "\n";
}
function undoFallback(current: string, before: string): string {
    const installed = withClaudeMdFallback(before);
    if (installed === null || installed === before)
        return current;
    const table = current.search(/^\[/m), end = table < 0 ? current.length : table;
    const beforeTable = before.search(/^\[/m), beforeRoot = before.slice(0, beforeTable < 0 ? before.length : beforeTable);
    const root = current.slice(0, end);
    const fields = root.match(/^[ \t]*(?:project_doc_fallback_filenames|"project_doc_fallback_filenames"|'project_doc_fallback_filenames')[ \t]*=[^\r\n]*/gm) ?? [];
    const previous = beforeRoot.match(/^[ \t]*(?:project_doc_fallback_filenames|"project_doc_fallback_filenames"|'project_doc_fallback_filenames')[ \t]*=[^\r\n]*/m)?.[0];
    if (fields.length > 1 || fields.some(field => !/^project_doc_fallback_filenames[ \t]*=[ \t]*\[[ \t]*"CLAUDE\.md"[ \t]*\][ \t]*$/.test(field) && field !== previous))
        throw new Error("The managed fallback setting was edited; leave this file for review.");
    const prior = beforeRoot.match(/^project_doc_fallback_filenames[^\r\n]*(?:\r?\n|$)/m)?.[0] ?? "";
    const restoredRoot = root.replace(/^project_doc_fallback_filenames[ \t]*=[ \t]*\[[ \t]*"CLAUDE\.md"[ \t]*\][ \t]*(?:\r?\n|$)/m, () => prior);
    return restoredRoot + current.slice(end);
}
