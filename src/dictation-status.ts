import fs from "node:fs";
import type { DB } from "./db.js";
import { loadGlossary } from "./dictation-clean.js";
import { dictationCleanerConfig } from "./dictation-runner.js";
import { dictationCleanupConfig } from "./owner-dictation.js";
export interface DictationStatusOptions {
    running: () => unknown;
    configPath: string;
    protectedNames?: () => string[];
    now?: () => number;
}
const MAX_REJECTED = 20;
function effective(raw: unknown) {
    const c = dictationCleanupConfig(raw);
    const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const cleaner = dictationCleanerConfig(r.cleaner);
    return { mode: c.mode, glossaryPath: c.glossaryPath, timeoutMs: c.timeoutMs,
        cleaner: cleaner ? { url: cleaner.url, secretPath: cleaner.secretPath, abortMs: cleaner.abortMs } : null };
}
export function dictationCleanupStatus(db: DB, o: DictationStatusOptions) {
    const now = o.now ?? Date.now;
    const running = effective(o.running());
    let disk: ReturnType<typeof effective> | null = null, diskError: string | null = null;
    try {
        const raw = JSON.parse(fs.readFileSync(o.configPath, "utf8"));
        disk = effective(raw && typeof raw === "object" ? (raw as Record<string, unknown>).dictationCleanup : undefined);
    }
    catch (e) {
        diskError = (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unreadable";
    }
    const changed = disk ? (Object.keys(running) as (keyof typeof running)[])
        .filter(k => JSON.stringify(running[k]) !== JSON.stringify(disk![k])) : [];
    const warnings: string[] = [];
    if (changed.length)
        warnings.push(`The config file changes ${changed.join(", ")}, but the running hub still uses the values it started with. Restart the hub to apply them.`);
    if (diskError)
        warnings.push(`The config file is ${diskError}, so a pending change cannot be checked.`);
    let names: string[] = [];
    try {
        names = o.protectedNames?.() ?? [];
    }
    catch {
        names = [];
    }
    const g = loadGlossary(running.glossaryPath, now(), { protectedNames: names });
    const always = g.entries.filter(e => e.mode === "always").length;
    const glossary = {
        path: running.glossaryPath, source: g.source, version: g.version,
        entries: { always, usually: g.entries.length - always }, names: g.names.length, flagged: g.flagged.length,
        skipped_lines: g.skippedLines, skipped_at: g.skippedAt ?? [], rejected_count: g.rejected.length, rejected: g.rejected.slice(0, MAX_REJECTED), truncated: g.truncated,
    };
    if (running.glossaryPath && g.source === "builtin")
        warnings.push("The glossary file is missing, so only the built-in names (Earmark, Resident) apply.");
    if (g.source === "last-good")
        warnings.push("The glossary file cannot be read now; the last copy that loaded is still in use.");
    if (g.source === "file" && !g.entries.length && !g.names.length)
        warnings.push("The glossary file loaded no entries and no names.");
    if (g.skippedLines)
        warnings.push(`${g.skippedLines} glossary line${g.skippedLines === 1 ? " is" : "s are"} (see skipped_at) in no known form and ${g.skippedLines === 1 ? "was" : "were"} skipped. Tables are not read: write \`heard, heard => Canonical\` under "## Always" or "## Heard as", and names under "## Always spelled".`);
    const refused = g.rejected.filter(r => r.reason !== "demoted_to_usually").length, demoted = g.rejected.length - refused;
    if (refused)
        warnings.push(`${refused} glossary term${refused === 1 ? " was" : "s were"} refused; see rejected.`);
    if (demoted)
        warnings.push(`${demoted} "Always" term${demoted === 1 ? " applies" : "s apply"} only when the context fits (an everyday word, or a protected name as target).`);
    if (g.truncated)
        warnings.push("The glossary is over its size limits; entries past them were dropped.");
    if (running.mode !== "off" && !running.cleaner)
        warnings.push("No cleaner is configured, so every dictated message stays raw.");
    let outcomes: Record<string, number> = {};
    try {
        const since = new Date(now() - 86400000).toISOString();
        outcomes = Object.fromEntries((db.prepare(`SELECT status,COUNT(*) n FROM owner_dictation WHERE created_at>=? GROUP BY status ORDER BY status`)
            .all(since) as {
            status: string;
            n: number;
        }[]).map(r => [r.status, r.n]));
    }
    catch { }
    return { running, config_file: disk, restart_needed: changed.length > 0, changed, glossary, outcomes_24h: outcomes, warnings };
}
