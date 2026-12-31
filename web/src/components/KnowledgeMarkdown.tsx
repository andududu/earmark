import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { knowledgeHref } from "./knowledgeLinks";

export { knowledgeHref, knowledgeSpaceHref } from "./knowledgeLinks";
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
export function pageTarget(value: string, current: string, paths: string[], root = false): string {
    try {
        value = decodeURIComponent(value);
    }
    catch { }
    const [name, anchor = ""] = value.split("#", 2);
    if (!name)
        return knowledgeHref(current, anchor);
    const folder = current.includes("/") ? current.slice(0, current.lastIndexOf("/") + 1) : "";
    const addMd = (p: string) => p.endsWith(".md") ? p : `${p}.md`;
    const namespace = /^(Agents\/[^/]+\/|Shared\/)/.exec(current)?.[1] || "";
    const absolute = normalize(name);
    const scoped = /^(Agents\/|Shared\/)/.test(absolute) ? absolute : namespace + absolute;
    const candidates = (root || name.startsWith("/")) ? [addMd(scoped)] : [addMd(normalize(folder + name)), addMd(scoped)];
    let target = candidates.find((p) => paths.includes(p));
    if (!target)
        target = paths.find((p) => candidates.some((c) => p.toLowerCase().replace(/ /g, "-") === c.toLowerCase().replace(/ /g, "-")));
    return knowledgeHref(target || candidates[0], anchor);
}
function wikiLinks(options: {
    current: string;
    paths: string[];
}) {
    return (tree: any) => {
        const walk = (node: any) => {
            if (!Array.isArray(node.children) || ["link", "linkReference"].includes(node.type))
                return;
            node.children = node.children.flatMap((child: any) => {
                if (child.type !== "text") {
                    walk(child);
                    return [child];
                }
                const parts: any[] = [];
                let offset = 0;
                for (const match of child.value.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
                    const index = match.index!;
                    if (index > offset)
                        parts.push({ type: "text", value: child.value.slice(offset, index) });
                    const split = match[1].split("|");
                    const label = split[0].trim(), target = (split[1] || split[0]).trim();
                    parts.push({ type: "link", url: pageTarget(target, options.current, options.paths, true), children: [{ type: "text", value: label }] });
                    offset = index + match[0].length;
                }
                if (!offset)
                    return [child];
                if (offset < child.value.length)
                    parts.push({ type: "text", value: child.value.slice(offset) });
                return parts;
            });
        };
        walk(tree);
    };
}
export function headingId(value: string) { return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-"); }
export function linkTarget(href: string, current: string, paths: string[]): string {
    if (href.startsWith("#wiki?") || href.startsWith("#knowledge?"))
        return href;
    if (/^https?:\/\//i.test(href)) {
        const url = new URL(href);
        
        return href;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//"))
        return href;
    if (/\.(pdf|png|jpe?g|gif|webp)(?:#.*)?$/i.test(href)) {
        const folder = current.includes("/") ? current.slice(0, current.lastIndexOf("/") + 1) : "";
        let name = href;
        try {
            name = decodeURIComponent(href);
        }
        catch { }
        return `/api/v1/ledger/knowledge/asset?path=${encodeURIComponent(normalize(name.startsWith("/") ? name : folder + name))}`;
    }
    return pageTarget(href, current, paths);
}
export default function KnowledgeMarkdown({ body, current, paths }: {
    body: string;
    current: string;
    paths: string[];
}) {
    const link = (href = "") => linkTarget(href, current, paths);
    const textOf = (node: any): string => node.type === "text" ? node.value : (node.children || []).map(textOf).join("");
    return <div className="knowledge-markdown"><Markdown skipHtml remarkPlugins={[remarkGfm, [wikiLinks, { current, paths }]]} components={{
            a: ({ href, children }) => { const target = link(href); return <a href={target} {...(!target.startsWith("#") ? { target: "_blank", rel: "noreferrer" } : {})}>{children}</a>; },
            img: ({ alt, src }) => <span className="muted">[Image: {alt || "attachment"}]{src && !/^(?:[a-z]+:)?\/\//i.test(src) && <a href={link(src)} target="_blank" rel="noreferrer"> Open</a>}</span>,
            h1: ({ node, children }) => <h1 id={headingId(textOf(node))}>{children}</h1>,
            h2: ({ node, children }) => <h2 id={headingId(textOf(node))}>{children}</h2>,
            h3: ({ node, children }) => <h3 id={headingId(textOf(node))}>{children}</h3>,
        }}>{body}</Markdown></div>;
}
