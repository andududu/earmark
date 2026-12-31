export type Section = {
    index: number;
    level: number;
    heading: string;
    start: number;
    end: number;
};
export class SectionError extends Error {
    constructor(message: string, public status = 400) { super(message); }
}
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
export function sections(text: string): Section[] {
    const found: Array<Omit<Section, "end" | "index">> = [];
    let fence: string | null = null;
    let at = 0;
    for (const line of text.split("\n")) {
        const plain = line.replace(/\r$/, "");
        const open = FENCE.exec(plain);
        if (fence) {
            if (open && open[1][0] === fence[0] && open[1].length >= fence.length && plain.trim() === open[1])
                fence = null;
        }
        else if (open)
            fence = open[1];
        else {
            const m = ATX.exec(plain);
            if (m)
                found.push({ level: m[1].length, heading: (m[2] ?? "").trim(), start: at });
        }
        at += line.length + 1;
    }
    return found.map((s, i) => {
        const next = found.slice(i + 1).find((n) => n.level <= s.level);
        return { ...s, index: i + 1, end: next ? next.start : text.length };
    });
}
export function findSection(all: Section[], ref: string): Section {
    const wanted = (ref ?? "").trim();
    if (!wanted)
        throw new SectionError("Name a section: its heading or @N from the section list.");
    const numbered = /^@(\d{1,4})$/.exec(wanted);
    if (numbered) {
        const hit = all.find((s) => s.index === Number(numbered[1]));
        if (!hit)
            throw new SectionError(`No section ${wanted}: this page has ${all.length} heading${all.length === 1 ? "" : "s"}.`, 404);
        return hit;
    }
    const fold = (s: string) => s.toLocaleLowerCase();
    const exact = all.filter((s) => fold(s.heading) === fold(wanted));
    const pick = exact.length ? exact : all.filter((s) => fold(s.heading).startsWith(fold(wanted)));
    if (pick.length === 1)
        return pick[0];
    if (!pick.length)
        throw new SectionError(`No heading matches "${wanted}".`, 404);
    throw new SectionError(`"${wanted}" matches ${pick.length} headings (${pick.map((s) => `@${s.index}`).join(", ")}); name one by @N.`, 409);
}
export function sectionText(text: string, s: Section): string {
    return text.slice(s.start, s.end);
}
export function replaceSection(text: string, s: Section, body: string): string {
    if (typeof body !== "string")
        throw new SectionError("Send the section's new Markdown as body.");
    const old = sectionText(text, s);
    const headingLine = old.split("\n")[0];
    const own = sections(body);
    const first = own[0]?.start === 0 ? own[0] : null;
    if (first && first.level < s.level)
        throw new SectionError(`The body's heading is level ${first.level}; this section is level ${s.level}. Keep the level, or leave the heading line out.`);
    const lead = first && first.level === s.level ? first : null;
    const tooHigh = own.find((h) => h !== lead && h.level <= s.level);
    if (tooHigh)
        throw new SectionError(`The body holds another heading at level ${tooHigh.level} ("${tooHigh.heading}"); replace one section at a time.`);
    const content = lead ? body : `${headingLine}\n${body.replace(/^\n+/, "")}`;
    const tail = s.end < text.length ? (/\n*$/.exec(old)?.[0] ?? "") : (old.endsWith("\n") ? "\n" : "");
    return text.slice(0, s.start) + content.replace(/\s+$/, "") + (tail || (s.end < text.length ? "\n" : "")) + text.slice(s.end);
}
