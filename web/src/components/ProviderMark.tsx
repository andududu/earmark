import { useEffect, useId, useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { modelSummary, PROVIDER_LABEL, type ModelFacts, type Provider } from "../agentModel";
const MARKS: Record<Provider, JSX.Element> = {
    anthropic: <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
    <path fill="currentColor" d="M9.6 2.5h2.3L16 13.5h-2.3zM4.2 2.5h2.4l4.1 11H8.4l-.9-2.4H3.3l-.8 2.4H.2zm-.3 6.6h2.9L5.4 5.2z"/>
  </svg>,
    openai: <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
    <g stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinejoin="round">
      {[0, 60, 120, 180, 240, 300].map(r => <path key={r} transform={`rotate(${r} 8 8)`} d="M8 2.2 L10.6 3.7 L10.6 6.7 L8 8 L5.4 6.7 L5.4 3.7 Z"/>)}
    </g>
  </svg>,
    google: <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
    <path fill="currentColor" d="M8 .8C8.5 4.6 11.4 7.5 15.2 8 11.4 8.5 8.5 11.4 8 15.2 7.5 11.4 4.6 8.5.8 8 4.6 7.5 7.5 4.6 8 .8z"/>
  </svg>,
};
export default function ProviderMark({ agent }: {
    agent: ModelFacts;
}) {
    const id = useId();
    const trigger = useRef<HTMLSpanElement>(null);
    const bubble = useRef<HTMLDivElement>(null);
    const [anchor, setAnchor] = useState<DOMRect | null>(null);
    const [position, setPosition] = useState<{
        left: number;
        top: number;
    } | null>(null);
    const summary = modelSummary(agent);
    const show = () => { const rect = trigger.current?.getBoundingClientRect(); if (rect) {
        setPosition(null);
        setAnchor(rect);
    } };
    const hide = () => setAnchor(null);
    useLayoutEffect(() => {
        if (!anchor || !bubble.current)
            return;
        const { width, height } = bubble.current.getBoundingClientRect();
        const below = window.innerHeight - anchor.bottom - 8;
        const top = below >= height ? anchor.bottom + 6 : anchor.top - height - 6;
        setPosition({ left: Math.max(12, Math.min(anchor.left - 8, window.innerWidth - width - 12)), top: Math.max(12, Math.min(top, window.innerHeight - height - 12)) });
    }, [anchor]);
    useEffect(() => {
        if (!anchor)
            return;
        const outside = (e: PointerEvent) => { if (!trigger.current?.contains(e.target as Node))
            hide(); };
        const escape = (e: KeyboardEvent) => { if (e.key === "Escape")
            hide(); };
        const moved = () => {
            const rect = trigger.current?.getBoundingClientRect();
            if (!rect || Math.abs(rect.top - anchor.top) > 4 || Math.abs(rect.left - anchor.left) > 4)
                hide();
        };
        window.addEventListener("pointerdown", outside);
        window.addEventListener("keydown", escape, true);
        window.addEventListener("scroll", moved, true);
        window.addEventListener("resize", moved);
        return () => {
            window.removeEventListener("pointerdown", outside);
            window.removeEventListener("keydown", escape, true);
            window.removeEventListener("scroll", moved, true);
            window.removeEventListener("resize", moved);
        };
    }, [anchor]);
    if (!summary.provider)
        return null;
    const tap = (event: SyntheticEvent) => { event.stopPropagation(); event.preventDefault(); show(); };
    return <>
    <span ref={trigger} className={`chat-provider ${summary.provider}`} role="img" tabIndex={0} aria-label={summary.text} aria-describedby={anchor ? id : undefined} onPointerEnter={event => { if (event.pointerType === "mouse")
        show(); }} onPointerLeave={event => { if (event.pointerType === "mouse")
        hide(); }} onFocus={show} onBlur={hide} onClick={tap} onKeyDown={event => { if (event.key === "Enter" || event.key === " ")
        tap(event); }}>
      {MARKS[summary.provider]}
    </span>
    {anchor && createPortal(<div ref={bubble} id={id} role="tooltip" className="chat-agent-tooltip chat-provider-tooltip" style={{ left: position?.left ?? anchor.left, top: position?.top ?? anchor.bottom + 6, visibility: position ? undefined : "hidden" }}>
      <b>{PROVIDER_LABEL[summary.provider]}</b>
      {summary.lines.map(line => <div key={line.label}><span className="chat-provider-label">{line.label}</span> {line.value}</div>)}
    </div>, document.body)}
  </>;
}
