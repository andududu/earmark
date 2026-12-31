import AgentName from "./AgentName";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { fmtWhen, type LedgerAgent } from "../api";
import { isAgentRunning } from "./AgentPresence";
import { agentSummary } from "./AgentDescription";
export const agentAbout = (agent: LedgerAgent) => agentSummary(agent) || "No description.";
const ownTooltip = (target: EventTarget) => !!(target as HTMLElement).closest?.(".chat-agent-info, .chat-note, .chat-note-input, .chat-provider");
const desktopPointer = () => typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches;
export default function AgentHoverCard({ agent, name, children }: {
    agent: LedgerAgent;
    name: string;
    children: ReactNode;
}) {
    const wrap = useRef<HTMLDivElement>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const card = useRef<HTMLDivElement>(null);
    const [at, setAt] = useState<{
        left: number;
        top: number;
    } | null>(null);
    const [top, setTop] = useState<number | null>(null);
    const clear = () => { if (timer.current)
        clearTimeout(timer.current); timer.current = null; };
    const show = (delay: number) => {
        clear();
        timer.current = setTimeout(() => {
            const row = wrap.current?.firstElementChild as HTMLElement | null;
            const rect = row?.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height))
                return;
            const left = Math.min(rect.right + 8, window.innerWidth - 332);
            setTop(null);
            setAt({ left: Math.max(12, left), top: rect.top });
        }, delay);
    };
    const hide = () => { clear(); setAt(null); setTop(null); };
    useLayoutEffect(() => {
        if (!at || !card.current)
            return;
        const height = card.current.getBoundingClientRect().height;
        setTop(Math.max(12, Math.min(at.top, window.innerHeight - height - 12)));
    }, [at]);
    useEffect(() => {
        if (!at)
            return;
        const away = () => hide();
        window.addEventListener("scroll", away, true);
        window.addEventListener("resize", away);
        return () => { window.removeEventListener("scroll", away, true); window.removeEventListener("resize", away); };
    }, [at]);
    useEffect(() => clear, []);
    const running = isAgentRunning(agent);
    const where = [agent.incognito ? "Private" : null, agent.machine].filter(Boolean).join(" · ");
    const state = running ? "Running" : agent.last_seen ? `Stopped · last seen ${fmtWhen(agent.last_seen)}` : "Stopped";
    return <div ref={wrap} className="chat-hover-anchor" onMouseEnter={event => { if (desktopPointer() && !ownTooltip(event.target))
        show(350); }} onMouseLeave={hide} onMouseOver={event => { if (ownTooltip(event.target))
        hide(); }} onFocus={event => { if (desktopPointer() && (event.target as HTMLElement).classList.contains("chat-row"))
        show(0); }} onBlur={hide} onKeyDown={event => { if (event.key === "Escape")
        hide(); }}>
    {children}
    {at && createPortal(<div ref={card} role="tooltip" className="chat-agent-tooltip chat-hover-card" style={{ left: at.left, top: top ?? at.top, visibility: top === null ? "hidden" : undefined }}>
      <b><AgentName name={name} agent={agent} showProject={false}/></b>
      <p className="chat-hover-about">{agentAbout(agent)}</p>
      <p className="chat-hover-meta">{[where, state].filter(Boolean).join(" · ")}</p>
    </div>, document.body)}
  </div>;
}
