import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { weeklyRing, type AgentAccount as Account } from "../agentAccount";
const R = 5, C = 2 * Math.PI * R;
export default function AgentAccount({ account }: {
    account: Account;
}) {
    const ring = account.weekly ? weeklyRing(account.weekly) : null;
    const aside = [account.name, account.address].filter(Boolean).join(", ");
    const title = [`Account: ${account.label}${aside ? ` (${aside})` : ""}`, ring?.title].filter(Boolean).join(" · ");
    const id = useId(), host = useRef<HTMLSpanElement>(null), ringRef = useRef<SVGSVGElement>(null), bubble = useRef<HTMLDivElement>(null);
    const [anchor, setAnchor] = useState<DOMRect | null>(null), [pos, setPos] = useState({ left: 12, top: 12 });
    const leave = useRef<ReturnType<typeof setTimeout> | null>(null);
    const open = () => { if (leave.current)
        clearTimeout(leave.current); const r = [host.current, ringRef.current].map(el => el?.getBoundingClientRect()).find(b => b && b.width > 0); if (r)
        setAnchor(r); };
    const close = () => { if (leave.current)
        clearTimeout(leave.current); leave.current = setTimeout(() => setAnchor(null), 120); };
    useLayoutEffect(() => {
        if (!anchor || !bubble.current)
            return;
        const { width, height } = bubble.current.getBoundingClientRect();
        const below = window.innerHeight - anchor.bottom - 12;
        const top = below >= height || below >= anchor.top ? anchor.bottom + 8 : anchor.top - height - 8;
        setPos({ left: Math.max(12, Math.min(anchor.left - 12, window.innerWidth - width - 12)), top: Math.max(12, Math.min(top, window.innerHeight - height - 12)) });
    }, [anchor]);
    useEffect(() => {
        if (!anchor)
            return;
        const shut = () => setAnchor(null);
        const outside = (e: PointerEvent) => { const t = e.target as Node; if (!host.current?.contains(t) && !ringRef.current?.contains(t) && !bubble.current?.contains(t))
            shut(); };
        const key = (e: KeyboardEvent) => { if (e.key === "Escape") {
            e.stopPropagation();
            shut();
        } };
        window.addEventListener("pointerdown", outside);
        window.addEventListener("keydown", key, true);
        window.addEventListener("scroll", shut, true);
        window.addEventListener("resize", shut);
        return () => {
            window.removeEventListener("pointerdown", outside);
            window.removeEventListener("keydown", key, true);
            window.removeEventListener("scroll", shut, true);
            window.removeEventListener("resize", shut);
        };
    }, [anchor]);
    useEffect(() => () => { if (leave.current)
        clearTimeout(leave.current); }, []);
    const hover = { onMouseEnter: open, onMouseLeave: close, onClick: open };
    return <span className={`agent-account${account.weekly?.stale ? " stale" : ""}`} data-account={account.label}>
    {ring && <svg ref={ringRef} {...hover} className={`agent-account-ring ${ring.tone}`} viewBox="0 0 14 14" width="13" height="13" aria-hidden="true" data-percent={ring.percent}>
      <circle className="track" cx="7" cy="7" r={R}/>
      {ring.fill > 0 && <circle className="fill" cx="7" cy="7" r={R} strokeDasharray={`${C * ring.fill} ${C}`} transform="rotate(-90 7 7)"/>}
    </svg>}
    <span ref={host} {...hover} className="agent-account-label" tabIndex={0} aria-label={title} aria-describedby={anchor ? id : undefined} onFocus={open} onBlur={close}>{account.label}</span>
    {anchor && createPortal(<div ref={bubble} id={id} role="tooltip" className="chat-agent-tooltip agent-account-card" style={{ left: pos.left, top: pos.top }} onMouseEnter={() => { if (leave.current)
            clearTimeout(leave.current); }} onMouseLeave={close}>
      <b>{account.label}</b>
      {account.name && <span>{account.name}</span>}
      {account.address && <span className="agent-account-card-address">{account.address}</span>}
      {ring && <span>{ring.title}</span>}
    </div>, document.body)}
  </span>;
}
export function AgentAccountSkeleton() {
    return <span className="agent-account agent-account-loading" aria-hidden="true">
    <span className="skeleton agent-account-skel-ring"/>
    <span className="skeleton agent-account-skel-label"/>
  </span>;
}
