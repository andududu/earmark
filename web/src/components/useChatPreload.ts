import { useEffect, useMemo, useRef } from "react";
import type { LedgerAgent } from "../api";
import { PRELOAD, preloadChat, preloadQueue } from "../chatPreload";
import { residentHandle } from "../homeRoute";
import { isAgentRunning } from "./AgentPresence";
type RowProps = {
    "data-preload": string;
    ref: (el: HTMLElement | null) => void;
    onPointerEnter: (e: React.PointerEvent) => void;
    onPointerLeave: (e: React.PointerEvent) => void;
    onPointerDown: (e: React.PointerEvent) => void;
    onFocus: () => void;
    onBlur: () => void;
};
export default function useChatPreload(agents: LedgerAgent[], skip: (handle: string) => boolean, warm: LedgerAgent[] = [], live = true): (agent: LedgerAgent) => Partial<RowProps> {
    const byHandle = useRef(new Map<string, LedgerAgent>());
    byHandle.current = new Map(agents.map(agent => [agent.handle, agent]));
    const skipRef = useRef(skip);
    skipRef.current = skip;
    const queue = useMemo(() => preloadQueue((agent, done) => preloadChat(agent, {
        socket: url => new WebSocket(url) as unknown as ReturnType<Parameters<typeof preloadChat>[1]["socket"]>, fetch: (input, init) => fetch(input, init), running: isAgentRunning,
        wakeable: agent => !agent.external && !agent.incognito && agent.handle !== residentHandle(),
    }, done)), []);
    const warmRef = useRef(warm);
    warmRef.current = warm;
    const warmKey = warm.map(agent => `${agent.handle}:${agent.session_uuid ?? ""}`).join(",");
    useEffect(() => {
        if (!live || !warmKey)
            return;
        const pass = () => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden")
                return;
            try {
                if (localStorage.getItem("earmark.chat.warm") === "0")
                    return;
            }
            catch { }
            for (const agent of warmRef.current)
                if (!skipRef.current(agent.handle))
                    queue.want(agent);
        };
        const first = setTimeout(pass, PRELOAD.warmDelay), again = setInterval(pass, PRELOAD.fresh);
        return () => { clearTimeout(first); clearInterval(again); };
    }, [live, warmKey, queue]);
    const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    const cancel = (handle: string) => {
        const timer = timers.current.get(handle);
        if (timer)
            clearTimeout(timer);
        timers.current.delete(handle);
        const agent = byHandle.current.get(handle);
        if (agent)
            queue.drop(agent);
    };
    const later = (handle: string, delay: number) => {
        if (skipRef.current(handle) || timers.current.has(handle))
            return;
        timers.current.set(handle, setTimeout(() => {
            timers.current.delete(handle);
            const agent = byHandle.current.get(handle);
            if (agent && !skipRef.current(handle))
                queue.want(agent);
        }, delay));
    };
    const observer = useMemo(() => {
        const noHover = typeof matchMedia === "function" && matchMedia("(hover: none)").matches;
        if (!noHover || typeof IntersectionObserver === "undefined")
            return null;
        return new IntersectionObserver(entries => {
            for (const entry of entries) {
                const handle = (entry.target as HTMLElement).dataset.preload;
                if (handle) {
                    if (entry.isIntersecting)
                        later(handle, PRELOAD.viewDelay);
                    else
                        cancel(handle);
                }
            }
        });
    }, []);
    useEffect(() => () => {
        observer?.disconnect();
        queue.clear();
        for (const timer of timers.current.values())
            clearTimeout(timer);
        timers.current.clear();
    }, [observer, queue]);
    const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());
    const refFor = (handle: string) => {
        let ref = refs.current.get(handle);
        if (!ref) {
            let current: HTMLElement | null = null;
            ref = el => { if (current)
                observer?.unobserve(current); current = el; if (el)
                observer?.observe(el); };
            refs.current.set(handle, ref);
        }
        return ref;
    };
    return (agent): Partial<RowProps> => agent.incognito ? {} : {
        "data-preload": agent.handle,
        ref: refFor(agent.handle),
        onPointerEnter: e => { if (e.pointerType !== "touch")
            later(agent.handle, PRELOAD.hoverDelay); },
        onPointerLeave: e => { if (e.pointerType !== "touch")
            cancel(agent.handle); },
        onPointerDown: e => { if (e.pointerType === "touch")
            later(agent.handle, 0); },
        onFocus: () => later(agent.handle, PRELOAD.hoverDelay),
        onBlur: () => { const timer = timers.current.get(agent.handle); if (timer) {
            clearTimeout(timer);
            timers.current.delete(agent.handle);
        } },
    };
}
