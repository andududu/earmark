const ASSET = /\.(pdf|png|jpe?g|gif|webp)(?:#.*)?$/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const normalize = (value: string) => {
    const parts: string[] = [];
    for (const part of value.split("/")) {
        if (part === "..")
            parts.pop();
        else if (part && part !== ".")
            parts.push(part);
    }
    return parts.join("/");
};
const fuzzy = (p: string) => p.toLowerCase().replace(/ /g, "-");
export function resolveLink(value: string, current: string, paths: ReadonlySet<string>, fuzzyPaths: FuzzyIndex, root = false): string | null {
    try {
        value = decodeURIComponent(value);
    }
    catch { }
    const name = value.split("#", 1)[0];
    if (!name)
        return null;
    const folder = current.includes("/") ? current.slice(0, current.lastIndexOf("/") + 1) : "";
    const addMd = (p: string) => p.endsWith(".md") ? p : `${p}.md`;
    const namespace = /^(Agents\/[^/]+\/|Shared\/)/.exec(current)?.[1] || "";
    const absolute = normalize(name);
    const scoped = /^(Agents\/|Shared\/)/.test(absolute) ? absolute : namespace + absolute;
    const candidates = (root || name.startsWith("/")) ? [addMd(scoped)] : [addMd(normalize(folder + name)), addMd(scoped)];
    const exact = candidates.find((p) => paths.has(p));
    if (exact)
        return exact;
    let best: {
        path: string;
        rank: number;
    } | undefined;
    for (const c of candidates) {
        const hit = fuzzyPaths.get(fuzzy(c));
        if (hit && (!best || hit.rank < best.rank))
            best = hit;
    }
    return best?.path ?? null;
}
export type FuzzyIndex = ReadonlyMap<string, {
    path: string;
    rank: number;
}>;
export function fuzzyIndex(paths: readonly string[]): Map<string, {
    path: string;
    rank: number;
}> {
    const index = new Map<string, {
        path: string;
        rank: number;
    }>();
    paths.forEach((p, rank) => { if (!index.has(fuzzy(p)))
        index.set(fuzzy(p), { path: p, rank }); });
    return index;
}
export function linkTargets(body: string): Array<{
    target: string;
    root: boolean;
}> {
    const out: Array<{
        target: string;
        root: boolean;
    }> = [];
    let fence: string | null = null;
    for (const line of body.split("\n")) {
        const open = FENCE.exec(line);
        if (fence) {
            if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim() === open[1])
                fence = null;
            continue;
        }
        if (open) {
            fence = open[1];
            continue;
        }
        const text = line.replace(/`[^`]*`/g, "");
        for (const m of text.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
            const split = m[1].split("|");
            out.push({ target: (split[1] || split[0]).trim(), root: true });
        }
        for (const m of text.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g))
            out.push({ target: m[1] ?? m[2], root: false });
    }
    return out;
}
export function pageLinks(source: string, body: string, paths: ReadonlySet<string>, fuzzyPaths: FuzzyIndex): Set<string> {
    const found = new Set<string>();
    for (const { target, root } of linkTargets(body)) {
        let resolved: string | null = null;
        const internal = /^#(?:wiki|knowledge)\?(.*)$/.exec(target);
        if (internal) {
            const p = new URLSearchParams(internal[1]).get("path");
            resolved = p && paths.has(p) ? p : null;
        }
        else if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//") || target.startsWith("#") || ASSET.test(target))
            continue;
        else
            resolved = resolveLink(target, source, paths, fuzzyPaths, root);
        if (resolved && resolved !== source)
            found.add(resolved);
    }
    return found;
}
