import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Icon from "./Icon";
let pointerOpener: HTMLElement | null = null;
if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", event => {
        pointerOpener = event.target instanceof Element ? event.target.closest<HTMLElement>("button, a[href], [role=button]") : null;
    }, true);
    document.addEventListener("keydown", () => { pointerOpener = null; }, true);
}
export default function Modal({ title, icon, onClose, children, }: {
    title: ReactNode;
    icon?: ReactNode;
    onClose: () => void;
    children: ReactNode;
}) {
    const backdrop = useRef<HTMLDivElement>(null);
    const titleId = useId();
    useEffect(() => {
        const returnTo = pointerOpener?.isConnected ? pointerOpener : document.activeElement instanceof HTMLElement ? document.activeElement : null;
        pointerOpener = null;
        const dialog = backdrop.current?.querySelector<HTMLElement>("[role=dialog]");
        if (!dialog)
            return;
        if (!dialog.contains(document.activeElement))
            dialog.focus({ preventScroll: true });
        const trap = (event: KeyboardEvent) => {
            if (event.key !== "Tab" || event.defaultPrevented || Array.from(document.querySelectorAll(".modal-backdrop")).at(-1) !== backdrop.current)
                return;
            const selector = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]';
            const portals = [...dialog.querySelectorAll('[aria-expanded="true"][aria-controls]')]
                .map(trigger => document.getElementById(trigger.getAttribute("aria-controls")!)).filter((panel): panel is HTMLElement => !!panel);
            const items = [dialog, ...portals].flatMap(root => [...root.querySelectorAll<HTMLElement>(selector)])
                .filter(el => el.getClientRects().length && !el.closest("[hidden]"));
            const at = items.indexOf(document.activeElement as HTMLElement);
            if (!items.length) {
                event.preventDefault();
                dialog.focus();
            }
            else if (event.shiftKey && at <= 0) {
                event.preventDefault();
                items.at(-1)!.focus();
            }
            else if (!event.shiftKey && (at < 0 || at === items.length - 1)) {
                event.preventDefault();
                items[0].focus();
            }
        };
        window.addEventListener("keydown", trap);
        return () => {
            window.removeEventListener("keydown", trap);
            if (returnTo?.isConnected && !returnTo.closest("[hidden]"))
                returnTo.focus({ preventScroll: true });
        };
    }, []);
    useEffect(() => {
        const h = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && Array.from(document.querySelectorAll('.modal-backdrop')).at(-1) === backdrop.current) {
            e.preventDefault();
            onClose();
        } };
        window.addEventListener("keydown", h);
        return () => window.removeEventListener("keydown", h);
    }, [onClose]);
    return createPortal(<div ref={backdrop} className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3 id={titleId}>
            {icon}
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
          </h3>
          <button className="linkish muted" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <Icon name="x" size={16}/>
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>, document.body);
}
