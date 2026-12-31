import { useMemo, useState, type MouseEvent } from "react";
import type { KnowledgeSpace, KnowledgeSummary } from "../api";
import { knowledgeHref } from "./knowledgeLinks";
import { scrollPageTop } from "../navigation";
type Node = {
    key: string;
    name: string;
    page?: KnowledgeSummary;
    children: Map<string, Node>;
};
const STORE = "earmark.wiki.tree";
const readOpen = (): Set<string> => {
    try {
        const v = JSON.parse(localStorage.getItem(STORE) || "[]");
        return new Set(Array.isArray(v) ? v.filter((k) => typeof k === "string").slice(0, 2000) : []);
    }
    catch {
        return new Set();
    }
};
const writeOpen = (open: Set<string>) => { try {
    localStorage.setItem(STORE, JSON.stringify([...open].slice(0, 2000)));
}
catch { } };
const order = (a: Node, b: Node) => (a.page?.title || a.name).localeCompare(b.page?.title || b.name, undefined, { sensitivity: "base" });
export function buildTree(pages: KnowledgeSummary[], spaces: KnowledgeSpace[], grouped: boolean): Node[] {
    const root: Node = { key: "", name: "", children: new Map() };
    const child = (parent: Node, name: string) => {
        let n = parent.children.get(name);
        if (!n) {
            n = { key: `${parent.key}/${name}`, name, children: new Map() };
            parent.children.set(name, n);
        }
        return n;
    };
    for (const p of pages) {
        let at = root;
        if (grouped) {
            at = child(root, p.space);
            at.name = spaces.find((s) => s.id === p.space)?.name || (p.space === "shared" ? "Shared" : p.owner_name || p.space.replace(/^agent:/, ""));
        }
        const parts = p.relative_path.replace(/\.md$/, "").split("/");
        parts.forEach((part, i) => { at = child(at, part); if (i === parts.length - 1)
            at.page = p; });
    }
    const top = [...root.children.values()];
    if (grouped)
        return top.sort((a, b) => Number(b.key === "/shared") - Number(a.key === "/shared") ||
            spaces.findIndex((s) => `/${s.id}` === a.key) - spaces.findIndex((s) => `/${s.id}` === b.key) || order(a, b));
    return top.sort(order);
}
export default function KnowledgeTree({ pages, spaces, grouped, selected }: {
    pages: KnowledgeSummary[];
    spaces: KnowledgeSpace[];
    grouped: boolean;
    selected: string;
}) {
    const tree = useMemo(() => buildTree(pages, spaces, grouped), [pages, spaces, grouped]);
    const [open, setOpen] = useState(readOpen);
    const path = useMemo(() => {
        const keys = new Set<string>();
        const walk = (nodes: Iterable<Node>): boolean => { for (const n of nodes) {
            if (n.page?.path === selected || walk(n.children.values())) {
                keys.add(n.key);
                return true;
            }
        } return false; };
        walk(tree);
        return keys;
    }, [tree, selected]);
    const toggle = (key: string, now: boolean) => setOpen((old) => { const next = new Set(old); if (now)
        next.delete(key);
    else
        next.add(key); writeOpen(next); return next; });
    const follow = (event: MouseEvent<HTMLAnchorElement>) => { if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
        scrollPageTop(); };
    const rows = (nodes: Node[], depth: number) => <ul role={depth ? "group" : "tree"} aria-label={depth ? undefined : "Page tree"} className="knowledge-tree-list">
    {nodes.map((n) => {
            const kids = [...n.children.values()].sort(order);
            const isOpen = kids.length > 0 && (open.has(n.key) || path.has(n.key));
            const label = n.page?.title || n.name;
            return <li key={n.key} role="treeitem" aria-label={label} aria-expanded={kids.length ? isOpen : undefined} aria-selected={n.page?.path === selected}>
        <div className={`knowledge-tree-row${n.page?.path === selected ? " selected" : ""}`} style={{ paddingLeft: 4 + depth * 14 }}>
          {kids.length ? <button type="button" className="knowledge-tree-toggle" aria-label={`${isOpen ? "Collapse" : "Expand"} ${label}`} onClick={() => toggle(n.key, isOpen)}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" style={{ transform: isOpen ? "rotate(90deg)" : undefined }}><path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
          </button> : <span className="knowledge-tree-toggle" aria-hidden="true"/>}
          {n.page ? <a href={knowledgeHref(n.page.path)} onClick={follow} title={n.page.relative_path}>{label}</a>
                    : <button type="button" className="knowledge-tree-folder" onClick={() => toggle(n.key, isOpen)}>{label}</button>}
        </div>
        {isOpen && rows(kids, depth + 1)}
      </li>;
        })}
  </ul>;
    return <nav className="knowledge-tree reveal" aria-label="Knowledge pages">{tree.length ? rows(tree, 0) : <p className="muted small">No pages.</p>}</nav>;
}
