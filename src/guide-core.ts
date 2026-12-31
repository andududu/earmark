import type { DB } from "./db.js";
export const GUIDE_COMMAND = 'node "$(cat ~/.earmark/repo-path)/scripts/hub-get.mjs" /llms.txt';
type Known = {
    prefix: string;
    slug: string;
    hint: string;
};
const KNOWN: Known[] = [{prefix:"Working with the owner",slug:"owner",hint:"Owner instructions and authority"},{prefix:"Your name and bio",slug:"name",hint:"Registration and messaging identity"}];
export const CORE_SLUGS = ["owner","name"] as const;
export type GuideSection = {
    slug: string;
    heading: string;
    hint: string | null;
    text: string;
};
const autoSlug = (heading: string) => heading.toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "section";
export function splitGuide(guide: string): {
    head: string;
    sections: GuideSection[];
} {
    const parts = guide.split(/\n(?=## )/);
    const head = parts.shift() ?? "";
    const used = new Set<string>();
    const sections = parts.map(text => {
        const heading = text.slice(3, text.indexOf("\n") < 0 ? undefined : text.indexOf("\n")).trim();
        const known = KNOWN.find(k => heading.startsWith(k.prefix));
        let slug = known?.slug ?? autoSlug(heading);
        for (let n = 2; used.has(slug); n++)
            slug = `${known?.slug ?? autoSlug(heading)}-${n}`;
        used.add(slug);
        return { slug, heading, hint: known?.hint ?? null, text };
    });
    return { head, sections };
}
export function guideCore(generated: string, owner: string | null, hub: string, auth: string): string {
    const { head, sections } = splitGuide(generated);
    const core = sections.filter(s => (CORE_SLUGS as readonly string[]).includes(s.slug));
    const rest = sections.filter(s => !core.includes(s));
    const index = [
        "## Other guide sections",
        "Read your installation’s instructions before acting. Fetch a named section with the same authorization:",
        `  curl -s '${hub}/llms.txt?section=name' ${auth}`,
        `The whole guide at once: ${hub}/llms.txt?full=1`,
        ...rest.map(s => `- ${s.slug}: ${s.hint ?? s.heading}`),
    ].join("\n");
    return [head, ...(owner ? [owner.replace(/\n+$/, "\n")] : []), ...core.map(s => s.text), index].join("\n");
}
export function guideSections(generated: string, slugs: string[], owner: string | null = null): {
    text: string;
} | {
    unknown: string[];
    valid: string[];
} {
    const sections = [...(owner ? [{ slug: "siteowners-guidance", heading: "Owner's guidance", hint: null, text: owner.replace(/\n+$/, "") }] : []),
        ...splitGuide(generated).sections];
    const wanted = new Set(slugs.map(s => s.trim().toLowerCase()).filter(Boolean));
    const unknown = [...wanted].filter(s => !sections.some(x => x.slug === s));
    if (unknown.length || !wanted.size)
        return { unknown, valid: sections.map(s => s.slug) };
    return { text: sections.filter(s => wanted.has(s.slug)).map(s => s.text).join("\n") };
}
export function countGuideFetch(db: DB, kind: string, bytes: number, now = new Date()): void {
    try {
        db.exec("CREATE TABLE IF NOT EXISTS guide_fetches (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, kind))");
        db.prepare("INSERT INTO guide_fetches(day,kind,n,bytes) VALUES(?,?,1,?) ON CONFLICT(day,kind) DO UPDATE SET n=n+1, bytes=bytes+excluded.bytes")
            .run(now.toISOString().slice(0, 10), kind.slice(0, 80), bytes);
    }
    catch { }
}
