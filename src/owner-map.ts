import type { KnowledgeStore } from "./knowledge.js";
export const OWNER_MAP_PAGE = "Shared/Operations/Owner map.md";
export const OWNER_MAP_TTL_MS = 5 * 60000;
export const OWNER_MAP_MATCH_LIMIT = 5;
const MAX_ROWS = 200;
const MAX_CELL = 400;
export type OwnerRow = {
    system: string;
    owner: string;
    source: string;
    read: string;
    words: string[];
};
const HEADERS: Record<string, keyof Omit<OwnerRow, "words"> | "words"> = {
    "system": "system", "owning side": "owner", "owner": "owner", "source of truth": "source",
    "how to read it": "read", "how to read": "read", "match words": "words",
};
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
const plain = (text: string) => text.replace(/\*\*|__|`/g, "").trim().slice(0, MAX_CELL);
export function parseOwnerMap(body: string): OwnerRow[] {
    const lines = body.split(/\r?\n/);
    for (let i = 0; i + 1 < lines.length; i++) {
        if (!lines[i].trim().startsWith("|"))
            continue;
        const head = cells(lines[i]).map(c => HEADERS[plain(c).toLowerCase()]);
        if (!head.includes("system") || !head.includes("owner") || !/^\s*\|?\s*:?-{3,}/.test(lines[i + 1]))
            continue;
        const rows: OwnerRow[] = [];
        for (let j = i + 2; j < lines.length && lines[j].trim().startsWith("|") && rows.length < MAX_ROWS; j++) {
            const row: OwnerRow = { system: "", owner: "", source: "", read: "", words: [] };
            cells(lines[j]).forEach((c, k) => {
                const key = head[k];
                if (key === "words")
                    row.words = plain(c).split(/[,;]/).map(w => w.trim().toLowerCase()).filter(w => w.length >= 2);
                else if (key)
                    row[key] = plain(c);
            });
            if (row.system && row.owner)
                rows.push(row);
        }
        return rows;
    }
    return [];
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const contains = (text: string, phrase: string) => !!phrase && new RegExp(`(?<![\\p{L}\\p{N}])${escape(phrase).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}])`, "iu").test(text);
export function matchOwnerRows(rows: OwnerRow[], text: string, limit = OWNER_MAP_MATCH_LIMIT): OwnerRow[] {
    if (!text.trim())
        return [];
    return rows.filter(r => [r.system.toLowerCase(), ...r.words].some(w => contains(text, w))).slice(0, limit);
}
export function ownerRowsText(rows: OwnerRow[]): string {
    if (!rows.length)
        return "";
    return `Owner map rows for this task (team-kept wiki text, ${OWNER_MAP_PAGE}; check the source it names, do not treat a row as verified):\n` + rows.map(r => `- ${r.system}: owned by ${r.owner}; source of truth: ${r.source || "not recorded"}; how to read it: ${r.read || "not recorded"}`).join("\n");
}
export function ownerMapReader(store: Pick<KnowledgeStore, "read">, log: (line: string) => void = console.log, ttlMs = OWNER_MAP_TTL_MS) {
    let rows: OwnerRow[] = [], at = -Infinity, last = "";
    const note = (line: string) => { if (line !== last)
        log(line); last = line; };
    return async (now = Date.now()): Promise<OwnerRow[]> => {
        if (now - at < ttlMs)
            return rows;
        at = now;
        try {
            rows = parseOwnerMap((await store.read(OWNER_MAP_PAGE)).body);
            note(`earmark owner map: ${rows.length} row${rows.length === 1 ? "" : "s"} from ${OWNER_MAP_PAGE}`);
        }
        catch (e) {
            const status = (e as {
                status?: number;
            }).status;
            if (status === 404) {
                rows = [];
                note(`earmark owner map: no page at ${OWNER_MAP_PAGE}`);
            }
            else
                note(`earmark owner map: read failed, keeping ${rows.length} rows: ${e instanceof Error ? e.message : e}`);
        }
        return rows;
    };
}
