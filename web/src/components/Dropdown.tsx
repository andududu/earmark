import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Icon, { type IconName } from "./Icon";
import "./dropdown.css";
export type DropdownOption = {
    value: string;
    label: string;
    group?: string;
    hint?: string;
    icon?: IconName;
    dot?: string;
    href?: string;
    current?: boolean;
};
export function Dropdown({ value, onChange, options, groupOrder, placeholder = "Choose…", ariaLabel, searchable, menu = false, inline = false, trigger, triggerClassName = "", className = "", closeKey }: {
    value?: string;
    onChange?: (value: string) => void;
    options: DropdownOption[];
    groupOrder?: string[];
    placeholder?: string;
    ariaLabel: string;
    searchable?: boolean;
    menu?: boolean;
    inline?: boolean;
    trigger?: ReactNode;
    triggerClassName?: string;
    className?: string;
    closeKey?: unknown;
}) {
    const [open, setOpen] = useState(false), [query, setQuery] = useState("");
    const [pos, setPos] = useState<{
        left: number;
        top?: number;
        bottom?: number;
        minWidth: number;
    } | null>(null);
    const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
    const id = useId();
    const withSearch = searchable ?? options.length > 8;
    const selected = options.find(option => option.value === value);
    const groups = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const shown = needle ? options.filter(o => `${o.label} ${o.hint ?? ""} ${o.group ?? ""}`.toLowerCase().includes(needle)) : options;
        const names = [...new Set(shown.map(o => o.group ?? ""))];
        const rank = (g: string) => g === "" ? -1 : groupOrder?.includes(g) ? groupOrder.indexOf(g) : (groupOrder?.length ?? 0);
        names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
        return names.map(name => ({ name, options: shown.filter(o => (o.group ?? "") === name) }));
    }, [options, groupOrder, query]);
    const place = () => {
        const r = button.current?.getBoundingClientRect();
        if (!r)
            return;
        const below = window.innerHeight - r.bottom;
        setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 368)), minWidth: r.width,
            ...(below < 320 && r.top > below ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
    };
    const items = () => [...(panel.current?.querySelectorAll<HTMLElement>("[data-dropdown-item]") ?? [])];
    const focusItem = (index: number) => { const all = items(); all[Math.max(0, Math.min(index, all.length - 1))]?.focus(); };
    const show = (focus: "first" | "selected" | "none" = "selected") => {
        button.current?.focus({ preventScroll: true });
        if (!inline)
            place();
        setQuery("");
        setOpen(true);
        requestAnimationFrame(() => {
            if (withSearch && focus !== "none") {
                panel.current?.querySelector<HTMLInputElement>("input")?.focus();
                return;
            }
            if (focus === "none")
                return;
            const all = items(), at = focus === "selected" ? all.findIndex(el => el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-current") === "page") : 0;
            focusItem(at < 0 ? 0 : at);
        });
    };
    const hide = (refocus = false) => { setOpen(false); if (refocus)
        button.current?.focus(); };
    useEffect(() => { setOpen(false); }, [closeKey]);
    useEffect(() => {
        if (!open)
            return;
        const outside = (e: Event) => { const t = e.target as Node; if (!root.current?.contains(t) && !panel.current?.contains(t))
            setOpen(false); };
        const scrolled = (e: Event) => { if (!inline && !panel.current?.contains(e.target as Node))
            setOpen(false); };
        document.addEventListener("pointerdown", outside);
        window.addEventListener("scroll", scrolled, true);
        window.addEventListener("resize", scrolled);
        return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("scroll", scrolled, true); window.removeEventListener("resize", scrolled); };
    }, [open, inline]);
    const pick = (option: DropdownOption) => { onChange?.(option.value); hide(!option.href); };
    const onPanelKey = (e: React.KeyboardEvent) => {
        const all = items(), at = all.indexOf(document.activeElement as HTMLElement);
        if (e.key === "Escape") {
            e.preventDefault();
            hide(true);
        }
        else if (e.key === "ArrowDown") {
            e.preventDefault();
            focusItem(at + 1);
        }
        else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (at <= 0 && withSearch)
                panel.current?.querySelector<HTMLInputElement>("input")?.focus();
            else
                focusItem(at - 1);
        }
        else if (e.key === "Home") {
            e.preventDefault();
            focusItem(0);
        }
        else if (e.key === "End") {
            e.preventDefault();
            focusItem(all.length - 1);
        }
        else if (e.key === "Enter" && document.activeElement?.tagName === "INPUT") {
            e.preventDefault();
            const first = groups[0]?.options[0];
            if (first) {
                if (first.href)
                    window.location.hash = first.href.replace(/^#/, "");
                pick(first);
            }
        }
    };
    const listId = `${id}-list`;
    const body = <div ref={panel} id={listId} className={`dropdown-panel ${inline ? "inline" : "floating"}`} hidden={inline ? undefined : !open} style={inline ? undefined : pos ? { left: pos.left, top: pos.top, bottom: pos.bottom, minWidth: pos.minWidth } : undefined} onKeyDown={onPanelKey} onBlur={e => { if (open && !root.current?.contains(e.relatedTarget as Node) && !panel.current?.contains(e.relatedTarget as Node))
        setOpen(false); }}>
    {withSearch && <input className="dropdown-search" type="search" aria-label={`Search ${ariaLabel}`} placeholder="Search…" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            focusItem(0);
        } }}/>}
    <div className="dropdown-list" role={menu ? undefined : "listbox"} aria-label={ariaLabel}>
      {groups.map(group => <div key={group.name || "-"} role="group" aria-label={group.name || undefined}>
        {group.name && <div className="dropdown-group">{group.name}</div>}
        {group.options.map(option => {
                const inner = <>{option.dot && <span className="dot" style={{ background: option.dot }}/>}{option.icon && <Icon name={option.icon}/>}
            <span className="dropdown-label">{option.label}</span>{option.hint && <span className="dropdown-hint">{option.hint}</span>}
            {!menu && option.value === value && <Icon name="check" size={13}/>}</>;
                return option.href
                    ? <a key={option.value} data-dropdown-item href={option.href} className={`dropdown-item ${option.current ? "active" : ""}`} aria-current={option.current ? "page" : undefined} onClick={() => pick(option)}>{inner}</a>
                    : <button key={option.value} data-dropdown-item type="button" role={menu ? "menuitem" : "option"} aria-selected={menu ? undefined : option.value === value} className={`dropdown-item ${option.value === value ? "selected" : ""}`} onClick={() => pick(option)}>{inner}</button>;
            })}
      </div>)}
      {!groups.length && <div className="dropdown-empty">No matches.</div>}
    </div>
  </div>;
    return <div ref={root} className={`dropdown ${open ? "open" : ""} ${className}`}>
    <button ref={button} type="button" className={`dropdown-trigger ${triggerClassName}`} aria-label={trigger ? undefined : `${ariaLabel}: ${selected?.label ?? placeholder}`} aria-haspopup={menu ? undefined : "listbox"} aria-expanded={open} aria-controls={listId} onClick={() => open ? hide() : show(menu ? "none" : "selected")} onKeyDown={e => { if (open && e.key === "Escape") {
        e.preventDefault();
        hide(true);
    }
    else if (open && e.key === "ArrowDown") {
        e.preventDefault();
        focusItem(0);
    }
    else if (!open && (e.key === "ArrowDown" || (!menu && (e.key === "Enter" || e.key === " ")))) {
        e.preventDefault();
        show(menu ? "first" : "selected");
    } }}>
      {trigger ?? <>{selected?.dot && <span className="dot" style={{ background: selected.dot }}/>}
        <span className={`dropdown-value ${selected ? "" : "placeholder"}`}>{selected?.label ?? placeholder}</span></>}
      <Icon name="chevron" size={12}/>
    </button>
    {inline ? body : createPortal(body, document.body)}
  </div>;
}
export default Dropdown;
