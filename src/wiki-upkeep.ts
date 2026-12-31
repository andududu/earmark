import { createHash } from "node:crypto";
import type { DB } from "./db.js";
export const WIKI_UPKEEP_SCHEMA_VERSION = 1;
export const UPKEEP_MAX_SOURCES = 400;
export const UPKEEP_SHARED_PREFIXES = ["channel:", "project:"] as const;
export const UPKEEP_PAGE_PREFIX = "Shared/Operations/Daily/";
export type UpkeepSource = {
    id: number;
    from: string;
    to: string;
    kind: string;
    topic: string;
    ts: string;
    body: string;
};
export type UpkeepWithheld = {
    guest: number;
    credential: number;
    truncated: number;
};
export type UpkeepSelection = {
    schemaVersion: 1;
    day: string;
    timeZone: string;
    sources: UpkeepSource[];
    withheld: UpkeepWithheld;
    digest: string;
};
const CREDENTIAL_SHAPED: RegExp[] = [
    /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/,
    /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
    /\b(?:api[_-]?key|secret|password|passphrase|token|credential)\s*[:=]\s*\S{8,}/i,
    /\b[A-Fa-f0-9]{32,}\b/,
    /\b(?:sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{16,}\b/,
    /\bsk-ant-[a-z0-9]+-[A-Za-z0-9_-]{16,}/,
    /\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-){1,3}[A-Za-z0-9_]{20,}/,
    /\bem_[a-z]+_[A-Za-z0-9]{16,}/,
];
export function credentialShaped(body: string): boolean {
    return CREDENTIAL_SHAPED.some((pattern) => pattern.test(body));
}
export function redactCredentials(body: string, marker: string, extra: readonly RegExp[] = []): {
    text: string;
    redacted: boolean;
} {
    const patterns = [...CREDENTIAL_SHAPED, ...extra];
    const shaped = (s: string) => patterns.some(p => new RegExp(p.source, p.flags.replace("g", "")).test(s));
    if (!shaped(body))
        return { text: body, redacted: false };
    let out = body;
    for (const p of patterns)
        out = out.replace(new RegExp(p.source, p.flags.includes("g") ? p.flags : p.flags + "g"), marker);
    return { text: shaped(out) ? marker : out, redacted: true };
}
const UPKEEP_PROVIDER_KEYS = [
    /gl(?:pat|oas|dt|rt|rtr|cbt|jsrt|ptt|ft|imt|agent|wt|soat|ffct|hcat)-[A-Za-z0-9_-]{16,}/g,
    /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9_])/g,
    /hf_[A-Za-z0-9]{34}(?![A-Za-z0-9_])/g,
    /(?:gsk_|pplx-)[A-Za-z0-9]{32,}(?![A-Za-z0-9_-])/g,
    /xai-[A-Za-z0-9_]{32,}(?![A-Za-z0-9_-])/g,
    /do[por]_v1_[a-f0-9]{64}(?![a-f0-9])/g,
    /(?:dckr_(?:pat|oat)_|lin_(?:api|oauth)_|ntn_|sb_secret_|vcp_|PMAK-|ATATT3)[A-Za-z0-9_-]{16,}/g,
    /sntrys_[A-Za-z0-9+\/_-]{16,}(?:={1,2}_[A-Za-z0-9+\/_-]{16,})?/g,
    /sntryu_[a-f0-9]{64}(?![a-f0-9])/g,
    /dapi[a-f0-9]{32}[0-9]*(?![a-f0-9])/g,
    /dp\.(?:pt|st|ct|sa|scim|audit)\.[A-Za-z0-9._-]{16,}/g,
    /sh(?:pat|pca|ppa|pss)_[A-Za-z0-9_-]{16,}/g,
    /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
    /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{16,}/g,
    /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{16,}/gi,
    /(?:(?:xoxe\.)?(?:xox[bapors]-|xapp-(?=\d))|xwfp-|xoxe-1-)[A-Za-z0-9_-]{16,}/g,
    /(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,}/g,
    /GOCSPX-[A-Za-z0-9_-]{16,}/g,
    /ya29\.[A-Za-z0-9._~-]{16,}/g,
];
function redactUpkeepKeys(body: string): {
    text: string;
    redacted: boolean;
} {
    const marker = "[key left out]";
    let text = body.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, marker);
    for (const pattern of UPKEEP_PROVIDER_KEYS)
        text = text.replace(pattern, marker);
    text = text.replace(/hf_oauth_[A-Za-z0-9_-]{16,}/g, key => /\d/.test(key) ? marker : key);
    text = text.replace(/sk-admin-[A-Za-z0-9_-]{16,}/g, key => {
        const at = key.indexOf("T3BlbkFJ");
        return at >= 0 && key.length >= at + 8 + 16 ? marker : key;
    });
    text = text
        .replace(/(\bauthorization(?:\\?["'])?\s*:\s*(?:\\?["'])?Bearer\s+)[A-Za-z0-9._~+\/-]{16,}=*/gi, `$1${marker}`)
        .replace(/(\bBearer\s+)(?=[A-Za-z0-9._~+\/-]*\d)[A-Za-z0-9._~+\/-]{16,}=*/gi, `$1${marker}`)
        .replace(/(?:sk-(?:ant|or|proj|svcacct)-|gh[pousr]_|github_pat_|xox[baprs]-|ops_eyJ)[A-Za-z0-9_-]{16,}/g, marker)
        .replace(/\b(?:sk-|sk_|pk_|rk_)[A-Za-z0-9_-]{16,}\b/g, marker)
        .replace(/em_(?:access|source|autonomy)_[A-Fa-f0-9]{64}/g, marker)
        .replace(/AIza[A-Za-z0-9_-]{25,}/g, marker)
        .replace(/(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, marker)
        .replace(/(?<![0-9])\d+:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, marker)
        .replace(/(?<![0-9a-f])(?:[0-9a-f]{48}|[0-9a-f]{56})(?![0-9a-f])/gi, marker);
    return { text, redacted: text !== body };
}
export function ensureWikiUpkeepSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS wiki_upkeep_runs (
    day TEXT PRIMARY KEY,
    page_path TEXT NOT NULL,
    source_digest TEXT NOT NULL,
    written_digest TEXT NOT NULL,
    page_version TEXT,
    sources INTEGER NOT NULL,
    withheld TEXT NOT NULL,
    written_at TEXT NOT NULL
  )`);
}
function zoneOffsetMs(instant: number, timeZone: string): number {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, year: "numeric", month: "2-digit",
        day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(instant));
    const at = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(at("year"), at("month") - 1, at("day"), at("hour") % 24, at("minute"), at("second")) - instant;
}
export function dayBounds(day: string, timeZone: string): {
    start: number;
    end: number;
} {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
        throw new Error("Use a YYYY-MM-DD day.");
    const [y, m, d] = day.split("-").map(Number);
    const midnight = (year: number, month: number, date: number) => {
        const guess = Date.UTC(year, month - 1, date);
        let instant = guess - zoneOffsetMs(guess, timeZone);
        instant = guess - zoneOffsetMs(instant, timeZone);
        return instant;
    };
    const start = midnight(y, m, d);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    return { start, end: midnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()) };
}
function iso(ms: number): string { return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, ".$1Z"); }
export function selectUpkeepSources(db: DB, options: {
    day: string;
    timeZone?: string;
    limit?: number;
}): UpkeepSelection {
    const timeZone = options.timeZone ?? "UTC";
    const limit = Math.max(1, Math.min(options.limit ?? UPKEEP_MAX_SOURCES, UPKEEP_MAX_SOURCES));
    const { start, end } = dayBounds(options.day, timeZone);
    const shared = UPKEEP_SHARED_PREFIXES.map(() => "m.to_addr LIKE ?").join(" OR ");
    const rows = (db.prepare(`SELECT m.id, m.from_handle, m.to_addr, m.kind, m.topic, m.ts, m.body,
      COALESCE(a.external, 0) AS external
    FROM ledger_messages m LEFT JOIN ledger_agents a ON a.handle = m.from_handle
    WHERE m.ts >= ? AND m.ts < ? AND (${shared})
    ORDER BY m.id DESC LIMIT ?`)
        .all(iso(start), iso(end), ...UPKEEP_SHARED_PREFIXES.map((p) => p + "%"), limit + 1) as Array<{
        id: number;
        from_handle: string;
        to_addr: string;
        kind: string;
        topic: string;
        ts: string;
        body: string;
        external: number;
    }>);
    const withheld: UpkeepWithheld = { guest: 0, credential: 0, truncated: Math.max(0, rows.length - limit) };
    const sources: UpkeepSource[] = [];
    for (const row of rows.slice(0, limit).reverse()) {
        if (row.external) {
            withheld.guest++;
            continue;
        }
        const safe = redactUpkeepKeys(row.body);
        if (safe.redacted)
            withheld.credential++;
        sources.push({ id: row.id, from: row.from_handle, to: row.to_addr, kind: row.kind, topic: row.topic, ts: row.ts, body: safe.text });
    }
    return { schemaVersion: 1, day: options.day, timeZone, sources, withheld, digest: sourceDigest(options.day, sources, withheld) };
}
export function sourceDigest(day: string, sources: UpkeepSource[], withheld: UpkeepWithheld): string {
    const hash = createHash("sha256").update(`${WIKI_UPKEEP_SCHEMA_VERSION}\n${day}\n`);
    for (const s of sources)
        hash.update(`${s.id}\u0000${s.ts}\u0000${s.from}\u0000${s.to}\u0000${s.body}\n`);
    hash.update(`withheld:${withheld.guest}:${withheld.credential}:${withheld.truncated}`);
    return hash.digest("hex");
}
export function upkeepPagePath(day: string): string { return `${UPKEEP_PAGE_PREFIX}${day}.md`; }
export function previousDay(now: number, timeZone: string): string {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
    const [y, m, d] = today.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}
const MAX_LINE = 240;
function oneLine(body: string): string {
    const flat = body.replace(/\s+/g, " ").trim();
    return flat.length > MAX_LINE ? flat.slice(0, MAX_LINE - 1) + "…" : flat;
}
export function composeUpkeepPage(selection: UpkeepSelection, options: {
    summary?: string;
    hub?: string;
} = {}): string {
    const hub = options.hub ?? "";
    const lines: string[] = [`# ${selection.day}`, ""];
    lines.push(`Shared project surfaces for ${selection.day} (${selection.timeZone}), assembled from the message ledger.`, "Every entry cites the ledger id it came from; read the original before acting on a line.", "Only recognized key formats are masked; other secrets may remain.", "");
    if (options.summary?.trim()) {
        lines.push("## Summary", "", "<!-- generated from the cited messages below; the citations are authoritative -->", options.summary.trim(), "");
    }
    const byAddress = new Map<string, UpkeepSource[]>();
    for (const source of selection.sources) {
        const group = byAddress.get(source.to) ?? [];
        group.push(source);
        byAddress.set(source.to, group);
    }
    if (!selection.sources.length)
        lines.push("## Activity", "", "No shared messages were recorded for this day.", "");
    for (const address of [...byAddress.keys()].sort()) {
        lines.push(`## ${address}`, "");
        for (const source of byAddress.get(address)!)
            lines.push(`- [#${source.id}](${hub}/#messages?message=${source.id}) ${source.ts.slice(11, 16)} @${source.from} (${source.kind}/${source.topic}): ${oneLine(source.body)}`);
        lines.push("");
    }
    const { guest, credential, truncated } = selection.withheld;
    if (guest || credential || truncated) {
        lines.push("## Withheld", "");
        if (guest)
            lines.push(`- ${guest} message(s) from external guest senders are excluded from the fleet wiki.`);
        if (credential)
            lines.push(`- Key-like text was masked in ${credential} source message${credential === 1 ? "" : "s"} before excerpts were made.`);
        if (truncated)
            lines.push(`- more than ${selection.sources.length + guest} shared messages were recorded; this page is bounded and keeps the latest, so earlier ones are left out.`);
        lines.push("");
    }
    lines.push("---", "", `Maintained by the daily wiki upkeep job (schema ${WIKI_UPKEEP_SCHEMA_VERSION}). Direct messages,`, "machine reservations and session archives are never read. Edit this page freely:", "the job detects a human edit and stops rewriting the page.", "");
    return lines.join("\n");
}
export interface UpkeepKnowledgeStore {
    read(path: string): Promise<{
        body: string;
        version: string;
    } | null>;
    save(path: string, body: string, base: string | null, summary: string): Promise<{
        version: string;
    }>;
}
export function knowledgeUpkeepStore(store: {
    read(name: string): Promise<{
        body: string;
        version: string;
    }>;
    save(name: string, body: string, base: string | null, author: {
        name: string;
        handle: string;
        machine: string | null;
    }, summary: string): Promise<{
        version: string;
    }>;
}, author: {
    name: string;
    handle: string;
    machine: string | null;
}): UpkeepKnowledgeStore {
    return {
        async read(path) {
            try {
                const page = await store.read(path);
                return { body: page.body, version: page.version };
            }
            catch (error) {
                if ((error as {
                    status?: number;
                }).status === 404)
                    return null;
                throw error;
            }
        },
        async save(path, body, base, summary) { return { version: (await store.save(path, body, base, author, summary)).version }; },
    };
}
export type UpkeepSummarizer = (sources: UpkeepSource[]) => Promise<string>;
export type UpkeepOutcome = {
    schemaVersion: 1;
    day: string;
    pagePath: string;
    digest: string;
    sources: number;
    withheld: UpkeepWithheld;
    written: boolean;
    reason: "written" | "unchanged" | "page_edited_elsewhere" | "conflict";
    version?: string;
};
export async function runDailyUpkeep(deps: {
    db: DB;
    store: UpkeepKnowledgeStore;
    day: string;
    timeZone?: string;
    limit?: number;
    summarize?: UpkeepSummarizer;
    hub?: string;
}): Promise<UpkeepOutcome> {
    ensureWikiUpkeepSchema(deps.db);
    const selection = selectUpkeepSources(deps.db, { day: deps.day, timeZone: deps.timeZone, limit: deps.limit });
    const pagePath = upkeepPagePath(deps.day);
    const previous = deps.db.prepare("SELECT source_digest, written_digest, page_version FROM wiki_upkeep_runs WHERE day = ?")
        .get(deps.day) as {
        source_digest: string;
        written_digest: string;
        page_version: string | null;
    } | undefined;
    const page = await deps.store.read(pagePath);
    const base = { schemaVersion: 1 as const, day: deps.day, pagePath, digest: selection.digest,
        sources: selection.sources.length, withheld: selection.withheld };
    if (page && previous && createHash("sha256").update(page.body).digest("hex") !== previous.written_digest)
        return { ...base, written: false, reason: "page_edited_elsewhere", version: page.version };
    if (page && !previous)
        return { ...base, written: false, reason: "page_edited_elsewhere", version: page.version };
    if (previous && previous.source_digest === selection.digest && page)
        return { ...base, written: false, reason: "unchanged", version: page.version };
    const summary = deps.summarize ? await deps.summarize(selection.sources) : undefined;
    const body = composeUpkeepPage(selection, { summary, hub: deps.hub });
    let saved: {
        version: string;
    };
    try {
        saved = await deps.store.save(pagePath, body, page?.version ?? null, `Daily upkeep for ${deps.day}`);
    }
    catch (error) {
        if ((error as {
            status?: number;
        }).status !== 409)
            throw error;
        return { ...base, written: false, reason: "conflict", version: page?.version };
    }
    deps.db.prepare(`INSERT INTO wiki_upkeep_runs(day,page_path,source_digest,written_digest,page_version,sources,withheld,written_at)
      VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(day) DO UPDATE SET page_path=excluded.page_path, source_digest=excluded.source_digest,
      written_digest=excluded.written_digest, page_version=excluded.page_version, sources=excluded.sources,
      withheld=excluded.withheld, written_at=excluded.written_at`)
        .run(deps.day, pagePath, selection.digest, createHash("sha256").update(body).digest("hex"), saved.version, selection.sources.length, JSON.stringify(selection.withheld), new Date().toISOString());
    return { ...base, written: true, reason: "written", version: saved.version };
}
