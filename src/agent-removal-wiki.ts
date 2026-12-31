import { KnowledgeStore, pagePath } from './knowledge.js';
import type { RemovalPlace, RemovalTarget } from './agent-removal.js';
export interface RemovalPage {
    path: string;
    version: string;
    head: string;
    editedByOthers: boolean;
}
type Provenance = {
    creators: Set<string | null>;
    editors: Set<string | null>;
};
type Inventory = {
    head: string;
    pages: Map<string, {
        version: string;
        provenance: Provenance;
    }>;
};
const caches = new WeakMap<KnowledgeStore, Inventory>();
async function inventory(store: KnowledgeStore): Promise<Inventory> {
    const head = await store.head(), cached = caches.get(store);
    if (cached?.head === head)
        return cached;
    const paths = new Map<string, {
        version: string;
        provenance: Provenance;
    }>(), records = new Map<string, Provenance>();
    const entry = (name: string) => {
        let r = records.get(name);
        if (!r) {
            r = { creators: new Set(), editors: new Set() };
            records.set(name, r);
        }
        return r;
    };
    const tree = (await store.git(['ls-tree', '-r', '-z', head])).toString().split('\0').filter(Boolean);
    for (const line of tree) {
        const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/s.exec(line);
        if (!match || !match[3].endsWith('.md'))
            continue;
        try {
            pagePath(match[3]);
        }
        catch {
            continue;
        }
        paths.set(match[3], { version: match[2], provenance: entry(match[3]) });
    }
    const log = (await store.git(['log', '--reverse', '--topo-order', '--find-renames', '--format=%x1e%H%x1f%ae%x1f%(trailers:key=Earmark-Agent,valueonly)', '-z', '--name-status', head])).toString();
    for (const block of log.split('\x1e').filter(s => s.trim())) {
        const tokens = block.split('\0'), header = tokens.shift()!.trim().split('\x1f');
        if (header.length !== 3 || !/^[a-f0-9]{40}$/.test(header[0]))
            throw new Error('Unrecognized wiki history.');
        const claimed = header[2].trim(), actor = /^[a-z0-9][a-z0-9._-]{0,39}$/.test(claimed) && header[1].startsWith(claimed + '@') && header[1].endsWith('.earmark') ? claimed : null;
        while (tokens.length) {
            const status = tokens.shift()!.trim();
            if (!status)
                continue;
            if (!/^(?:[AMDT]|R\d+)$/.test(status))
                throw new Error('Unrecognized wiki change.');
            const name = tokens.shift();
            if (name === undefined)
                throw new Error('Incomplete wiki history.');
            if (status.startsWith('R')) {
                const next = tokens.shift();
                if (next === undefined)
                    throw new Error('Incomplete wiki rename.');
                const old = entry(name), dest = entry(next), combined = { creators: new Set([...old.creators, ...dest.creators]), editors: new Set([...old.editors, ...dest.editors, actor]) };
                for (const [p, r] of records)
                    if (r === old || r === dest)
                        records.set(p, combined);
                for (const [p, r] of paths)
                    if (r.provenance === old || r.provenance === dest)
                        r.provenance = combined;
                records.set(next, combined);
            }
            else {
                const r = entry(name);
                r.editors.add(actor);
                if (status === 'A')
                    r.creators.add(actor);
            }
        }
    }
    const result = { head, pages: paths };
    caches.set(store, result);
    return result;
}
export async function agentRemovalPages(store: KnowledgeStore, handle: string): Promise<RemovalPage[]> {
    const all = await inventory(store), pages: RemovalPage[] = [];
    for (const [name, p] of all.pages)
        if (p.provenance.creators.has(handle))
            pages.push({ path: name, version: p.version, head: all.head, editedByOthers: p.provenance.creators.size !== 1 || [...p.provenance.editors].some(a => a !== handle) });
    return pages;
}
export function removalWikiPreview(directory: string) {
    const store = new KnowledgeStore(directory);
    return async (target: RemovalTarget): Promise<RemovalPlace[]> => {
        try {
            const pages = await agentRemovalPages(store, target.handle);
            return [{ name: 'Wiki pages created by this agent', count: pages.filter(p => !p.editedByOthers).length, action: 'keep', reason: 'Current pages require the separate wiki confirmation. History stays.' },
                { name: 'Wiki pages edited by other people', count: pages.filter(p => p.editedByOthers).length, action: 'keep', reason: 'Other people’s edits must be preserved.' },
                ...pages.map(p => ({ name: 'Wiki page: ' + p.path, count: 1, action: 'keep' as const, reason: p.editedByOthers ? 'Other people have edited this page; it stays.' : 'Created by this agent; use the separate wiki confirmation to remove the current page.' })),
                { name: 'Wiki history', count: null, action: 'keep', reason: 'Normal page deletion makes one commit. Previous versions remain in history and backups.' }];
        }
        catch {
            return [{ name: 'Wiki pages and history', count: null, action: 'keep', reason: 'The wiki could not be checked. No wiki pages will be removed.' }];
        }
    };
}
export async function unverifiedAgentPages(store: KnowledgeStore, handle: string): Promise<RemovalPage[]> {
    const all = await inventory(store), pages: RemovalPage[] = [];
    for (const [name, p] of all.pages)
        if ((name === `Agents/${handle}.md` || name.startsWith(`Agents/${handle}/`)) && !p.provenance.creators.has(handle))
            pages.push({ path: name, version: p.version, head: all.head, editedByOthers: true });
    return pages;
}
