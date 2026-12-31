import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
export default function AgentTooltip({ label, title, icon, children, interactive = false, disabled = false }: {
    label: string;
    title: string;
    icon: ReactNode;
    children: ReactNode;
    interactive?: boolean;
    disabled?: boolean;
}) {
    const id = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const bubble = useRef<HTMLDivElement>(null);
    const returningFocus = useRef(false);
    const leave = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [anchor, setAnchor] = useState<DOMRect | null>(null);
    const [position, setPosition] = useState({ left: 12, top: 12 });
    const keepOpen = () => { if (leave.current)
        clearTimeout(leave.current); };
    const open = () => {
        if (disabled || returningFocus.current)
            return;
        keepOpen();
        const rect = trigger.current?.getBoundingClientRect();
        if (!rect)
            return;
        setAnchor(rect);
    };
    const scheduleClose = () => {
        keepOpen();
        leave.current = setTimeout(() => {
            if (interactive && (bubble.current?.contains(document.activeElement) || trigger.current === document.activeElement))
                return;
            setAnchor(null);
        }, 150);
    };
    useLayoutEffect(() => {
        if (disabled) {
            keepOpen();
            setAnchor(null);
            return;
        }
        if (!anchor || !bubble.current)
            return;
        const { width, height } = bubble.current.getBoundingClientRect();
        const below = window.innerHeight - anchor.bottom - 12;
        const top = below >= height || below >= anchor.top ? anchor.bottom + 8 : anchor.top - height - 8;
        setPosition({ left: Math.max(12, Math.min(anchor.left - 12, window.innerWidth - width - 12)),
            top: Math.max(12, Math.min(top, window.innerHeight - height - 12)) });
    }, [anchor, children, disabled]);
    useEffect(() => () => { if (leave.current)
        clearTimeout(leave.current); }, []);
    useEffect(() => {
        if (!anchor || disabled)
            return;
        const close = () => {
            setAnchor(null);
            if (interactive && bubble.current?.contains(document.activeElement)) {
                returningFocus.current = true;
                trigger.current?.focus();
                returningFocus.current = false;
            }
        };
        const scroll = (e: Event) => { if (!bubble.current?.contains(e.target as Node))
            close(); };
        const outside = (e: PointerEvent) => {
            if (!trigger.current?.contains(e.target as Node) && !bubble.current?.contains(e.target as Node))
                close();
        };
        const escape = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                close();
            }
        };
        window.addEventListener("pointerdown", outside);
        window.addEventListener("keydown", escape, true);
        window.addEventListener("scroll", scroll, true);
        window.addEventListener("resize", close);
        return () => {
            window.removeEventListener("pointerdown", outside);
            window.removeEventListener("keydown", escape, true);
            window.removeEventListener("scroll", scroll, true);
            window.removeEventListener("resize", close);
        };
    }, [anchor, disabled, interactive]);
    return <>
    <button ref={trigger} type="button" disabled={disabled} className="chat-agent-info" aria-label={label} aria-describedby={!interactive && anchor && !disabled ? id : undefined} aria-haspopup={interactive ? "dialog" : undefined} aria-expanded={interactive ? Boolean(anchor) : undefined} aria-controls={interactive && anchor ? id : undefined} onKeyDown={e => {
            if (!interactive || !anchor || e.shiftKey || !["Tab", "ArrowDown"].includes(e.key))
                return;
            const first = bubble.current?.querySelector<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex="0"]');
            if (first) {
                e.preventDefault();
                first.focus();
            }
        }} onMouseEnter={open} onMouseLeave={scheduleClose} onFocus={open} onBlur={scheduleClose} onClick={open}>
      {icon}
    </button>
    {anchor && !disabled && createPortal(<div ref={bubble} id={id} role={interactive ? "dialog" : "tooltip"} aria-label={interactive ? title : undefined} className="chat-agent-tooltip" style={{ left: position.left, top: position.top }} onMouseEnter={keepOpen} onMouseLeave={scheduleClose} onFocusCapture={keepOpen} onBlurCapture={scheduleClose}>
      <b>{title}</b>{children}
    </div>, document.body)}
  </>;
}
