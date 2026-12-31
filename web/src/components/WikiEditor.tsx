import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Editor, rootCtx, defaultValueCtx, editorViewOptionsCtx, editorViewCtx, remarkStringifyOptionsCtx } from "@milkdown/core";
import type { Ctx } from "@milkdown/ctx";
import { commonmark, turnIntoTextCommand, wrapInHeadingCommand, wrapInBulletListCommand, wrapInOrderedListCommand, wrapInBlockquoteCommand, createCodeBlockCommand, insertHrCommand, } from "@milkdown/preset-commonmark";
import { gfm, insertTableCommand } from "@milkdown/preset-gfm";
import { history } from "@milkdown/plugin-history";
import { listener, listenerCtx } from "@milkdown/plugin-listener";
import { clipboard } from "@milkdown/plugin-clipboard";
import { trailing } from "@milkdown/plugin-trailing";
import { indent } from "@milkdown/plugin-indent";
import { $prose, callCommand, getMarkdown } from "@milkdown/utils";
import { Plugin, TextSelection, type EditorState } from "@milkdown/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/prose/view";
import type { Node as ProseNode } from "@milkdown/prose/model";
import { filterSlash, moveSlash, slashQuery, type SlashBlock, type SlashItem } from "../wikiSlash";
const WIKI = /\[\[([^\]\n]+)\]\]/g;
function wikiDecorations(doc: ProseNode): DecorationSet {
    const found: Decoration[] = [];
    doc.descendants((node, pos) => {
        if (!node.isText || !node.text)
            return;
        for (const match of node.text.matchAll(WIKI)) {
            const split = match[1].split("|");
            found.push(Decoration.inline(pos + match.index!, pos + match.index! + match[0].length, { class: "wiki-link", "data-wiki": (split[1] || split[0]).trim() }));
        }
    });
    return DecorationSet.create(doc, found);
}
const wikiLinks = $prose(() => new Plugin({
    state: { init: (_, state) => wikiDecorations(state.doc), apply: (tr, old) => tr.docChanged ? wikiDecorations(tr.doc) : old },
    props: { decorations(state) { return this.getState(state); } },
}));
function findSlash(state: EditorState): {
    from: number;
    to: number;
    query: string;
} | null {
    const { selection } = state;
    if (!selection.empty)
        return null;
    const $from = selection.$from, parent = $from.parent;
    if (!parent.isTextblock || parent.type.spec.code)
        return null;
    const open = slashQuery(parent.textBetween(0, $from.parentOffset, undefined, "\ufffc"));
    if (!open)
        return null;
    const from = $from.start() + open.offset, to = $from.pos;
    const code = (marks: readonly {
        type: {
            spec: {
                code?: boolean;
            };
        };
    }[]) => marks.some((mark) => mark.type.spec.code);
    let inCode = code($from.marks());
    state.doc.nodesBetween(from, to, (node) => { if (code(node.marks))
        inCode = true; });
    return inCode ? null : { from, to, query: open.query };
}
function insertDivider(view: EditorView): boolean {
    const { state } = view, $pos = state.selection.$from, { hr, paragraph } = state.schema.nodes;
    if ($pos.depth !== 1 || !hr || !paragraph)
        return false;
    const empty = $pos.parent.content.size === 0, start = $pos.before(), end = $pos.after();
    const tr = empty ? state.tr.replaceWith(start, end, [hr.create(), paragraph.create()]) : state.tr.insert(end, [hr.create(), paragraph.create()]);
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, (empty ? start : end) + 2)).scrollIntoView());
    return true;
}
function applyBlock(ctx: Ctx, view: EditorView, block: SlashBlock): boolean {
    switch (block) {
        case "text": return callCommand(turnIntoTextCommand.key)(ctx);
        case "h1":
        case "h2":
        case "h3": return callCommand(wrapInHeadingCommand.key, Number(block.slice(1)))(ctx);
        case "bullet": return callCommand(wrapInBulletListCommand.key)(ctx);
        case "numbered": return callCommand(wrapInOrderedListCommand.key)(ctx);
        case "todo": {
            if (!callCommand(wrapInBulletListCommand.key)(ctx))
                return false;
            const $pos = view.state.selection.$from;
            for (let depth = $pos.depth; depth > 0; depth--) {
                const node = $pos.node(depth);
                if ("checked" in node.attrs) {
                    view.dispatch(view.state.tr.setNodeMarkup($pos.before(depth), undefined, { ...node.attrs, checked: false }));
                    break;
                }
            }
            return true;
        }
        case "quote": return callCommand(wrapInBlockquoteCommand.key)(ctx);
        case "code": return callCommand(createCodeBlockCommand.key)(ctx);
        case "table": return callCommand(insertTableCommand.key, { row: 3, col: 3 })(ctx);
        case "divider": return insertDivider(view) || callCommand(insertHrCommand.key)(ctx);
    }
}
function menuPlace(menu: {
    left: number;
    top: number;
    bottom: number;
}): React.CSSProperties {
    const height = window.visualViewport?.height ?? window.innerHeight, wanted = 330;
    const left = Math.max(8, Math.min(menu.left, window.innerWidth - 268));
    const below = height - menu.bottom, above = menu.top;
    if (below >= wanted || below >= above)
        return { left, top: menu.bottom + 6, maxHeight: Math.max(120, Math.min(320, below - 14)) };
    return { left, bottom: window.innerHeight - menu.top + 6, maxHeight: Math.max(120, Math.min(320, above - 14)) };
}
type SlashMenu = {
    from: number;
    to: number;
    query: string;
    items: SlashItem[];
    left: number;
    top: number;
    bottom: number;
};
export type WikiEditorProps = {
    markdown: string;
    docKey: string;
    onReady: (baseline: string) => void;
    onChange: (markdown: string) => void;
    onOpenLink: (target: {
        wiki?: string;
        href?: string;
    }) => void;
    label: string;
    bind?: (read: (() => string) | null) => void;
    readOnly?: boolean;
};
export default function WikiEditor({ markdown, docKey, onReady, onChange, onOpenLink, label, bind, readOnly = false }: WikiEditorProps) {
    const host = useRef<HTMLDivElement>(null);
    const handlers = useRef({ onReady, onChange, onOpenLink, bind });
    const made = useRef<Editor | null>(null);
    handlers.current = { onReady, onChange, onOpenLink, bind };
    const locked = useRef(readOnly);
    locked.current = readOnly;
    useEffect(() => { made.current?.action((ctx) => { const view = ctx.get(editorViewCtx); view.dispatch(view.state.tr); }); }, [readOnly]);
    const [menu, setMenu] = useState<SlashMenu | null>(null);
    const [active, setActive] = useState(0);
    const slash = useRef<{
        menu: SlashMenu | null;
        active: number;
        dismissed: number | null;
    }>({ menu: null, active: 0, dismissed: null });
    slash.current.menu = menu;
    slash.current.active = active;
    const choose = (item: SlashItem) => {
        const open = slash.current.menu, editor = made.current;
        if (!open || !editor)
            return;
        editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const typed = view.state.doc.textBetween(open.from, open.to);
            view.dispatch(view.state.tr.delete(open.from, open.to));
            if (!applyBlock(ctx, view, item.id)) {
                slash.current.dismissed = open.from;
                view.dispatch(view.state.tr.insertText(typed, open.from));
            }
            view.focus();
        });
        setMenu(null);
    };
    const chooseRef = useRef(choose);
    chooseRef.current = choose;
    useEffect(() => {
        const root = host.current;
        if (!root)
            return;
        let editor: Editor | null = null, gone = false;
        const madeRef = (value: Editor | null) => { made.current = value; };
        const report = (view: EditorView | null) => {
            const found = view && view.hasFocus() ? findSlash(view.state) : null;
            if (!found || slash.current.dismissed === found.from) {
                if (!found)
                    slash.current.dismissed = null;
                setMenu(null);
                return;
            }
            const at = view!.coordsAtPos(found.from);
            const items = filterSlash(found.query);
            const old = slash.current.menu;
            if (!old || old.query !== found.query || old.from !== found.from)
                setActive(0);
            const next = { ...found, items, left: at.left, top: at.top, bottom: at.bottom };
            slash.current.menu = next;
            setMenu(next);
        };
        const slashMenu = $prose(() => new Plugin({
            view: (view) => ({ update: () => report(view), destroy: () => setMenu(null) }),
            props: {
                handleDOMEvents: { blur: () => { setMenu(null); return false; }, focus: (view) => { report(view); return false; } },
                handleKeyDown: (_view, event) => {
                    const open = slash.current.menu;
                    if (!open || event.isComposing)
                        return false;
                    if (event.key === "Escape") {
                        slash.current.dismissed = open.from;
                        setMenu(null);
                        return true;
                    }
                    if (!open.items.length)
                        return false;
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        setActive(moveSlash(slash.current.active, event.key === "ArrowDown" ? 1 : -1, open.items.length));
                        return true;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                        chooseRef.current(open.items[Math.min(slash.current.active, open.items.length - 1)]);
                        return true;
                    }
                    return false;
                },
            },
        }));
        const follow = () => { if (slash.current.menu && made.current)
            made.current.action((ctx) => report(ctx.get(editorViewCtx))); };
        window.addEventListener("scroll", follow, true);
        window.addEventListener("resize", follow);
        Editor.make()
            .config((ctx) => {
            ctx.set(rootCtx, root);
            ctx.set(defaultValueCtx, markdown);
            ctx.update(remarkStringifyOptionsCtx, (options) => ({ ...options, bullet: "-" as const }));
            ctx.update(editorViewOptionsCtx, (options) => ({ ...options, editable: () => !locked.current, attributes: { "aria-label": label, role: "textbox", "aria-multiline": "true", class: "wiki-editor-prose", spellcheck: "true" } }));
            ctx.get(listenerCtx).markdownUpdated((_ctx, next, previous) => { if (next !== previous)
                handlers.current.onChange(next); });
        })
            .use(commonmark).use(gfm).use(history).use(listener).use(clipboard).use(trailing).use(indent).use(wikiLinks).use(slashMenu)
            .create()
            .then((made) => {
            if (gone) {
                void made.destroy();
                return;
            }
            editor = made;
            madeRef(made);
            handlers.current.onReady(made.action(getMarkdown()));
            handlers.current.bind?.(() => made.action(getMarkdown()));
        })
            .catch((error) => console.error("earmark wiki editor: could not start", error));
        return () => {
            window.removeEventListener("scroll", follow, true);
            window.removeEventListener("resize", follow);
            gone = true;
            made.current = null;
            handlers.current.bind?.(null);
            if (editor)
                void editor.destroy();
        };
    }, [docKey]);
    const click = (event: React.MouseEvent) => {
        const element = event.target as HTMLElement;
        const task = element.closest<HTMLElement>('li[data-item-type="task"]');
        if (task && made.current && !locked.current && event.clientX - task.getBoundingClientRect().left < 24) {
            event.preventDefault();
            made.current.action((ctx) => {
                const view = ctx.get(editorViewCtx);
                const pos = view.posAtDOM(task, 0) - 1, node = pos >= 0 ? view.state.doc.nodeAt(pos) : null;
                if (node && typeof node.attrs.checked === "boolean")
                    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: !node.attrs.checked }));
            });
            return;
        }
        const wiki = element.closest<HTMLElement>("[data-wiki]");
        const anchor = element.closest<HTMLAnchorElement>("a[href]");
        if (!wiki && !anchor)
            return;
        event.preventDefault();
        handlers.current.onOpenLink(wiki ? { wiki: wiki.dataset.wiki } : { href: anchor!.getAttribute("href") || "" });
    };
    return <>
    <div className={`wiki-editor knowledge-markdown${readOnly ? " locked" : ""}`} aria-busy={readOnly} ref={host} onClick={click}/>
    {menu && createPortal(<div className="wiki-slash-menu" role="listbox" aria-label="Turn into" style={menuPlace(menu)} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}>
        {menu.items.length ? menu.items.map((item, index) => (<button type="button" key={item.id} role="option" aria-selected={index === active} className={index === active ? "active" : undefined} onPointerMove={(event) => { if (event.movementX || event.movementY)
                setActive(index); }} onClick={() => choose(item)}>
            <span className="wiki-slash-label">{item.label}</span>
            <span className="wiki-slash-hint">{item.hint}</span>
          </button>)) : <div className="wiki-slash-empty">No block matches “{menu.query}”</div>}
      </div>, document.body)}
  </>;
}
