import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { createChatReadSync } from "../chatReadSync";
const KEY = "earmark.chat.read.v1";
const SAME_TAB = "earmark:chat-read";
type ReadState = Record<string, number>;
function readStored(): ReadState {
    try {
        const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
        if (!value || typeof value !== "object" || Array.isArray(value))
            return {};
        return Object.fromEntries(Object.entries(value).filter(([, id]) => Number.isSafeInteger(id) && id >= 0));
    }
    catch {
        return {};
    }
}
function merge(a: ReadState, b: ReadState): ReadState {
    const result = { ...a };
    for (const [address, id] of Object.entries(b))
        result[address] = Math.max(result[address] ?? 0, id);
    return result;
}
const hub = createChatReadSync({
    api,
    load: readStored,
    save: next => { try {
        localStorage.setItem(KEY, JSON.stringify(next));
    }
    catch { } },
    changed: () => window.dispatchEvent(new Event(SAME_TAB)),
    log: line => console.info(line),
});
const PULL_MS = 30000;
let watchers = 0, stopWatch: (() => void) | null = null;
function watchHub(): () => void {
    if (watchers++ === 0) {
        const pull = () => { if (document.visibilityState === "visible")
            void hub.pull(); };
        const timer = setInterval(pull, PULL_MS);
        document.addEventListener("visibilitychange", pull);
        window.addEventListener("focus", pull);
        pull();
        stopWatch = () => { clearInterval(timer); document.removeEventListener("visibilitychange", pull); window.removeEventListener("focus", pull); };
    }
    return () => { if (--watchers === 0) {
        stopWatch?.();
        stopWatch = null;
    } };
}
export default function useChatReadState() {
    const [read, setRead] = useState(readStored);
    const markRead = useCallback((address: string, id: number) => {
        if (!id)
            return;
        setRead((previous) => {
            if ((previous[address] ?? 0) >= id)
                return previous;
            const next = merge(merge(previous, readStored()), { [address]: id });
            try {
                localStorage.setItem(KEY, JSON.stringify(next));
            }
            catch { }
            queueMicrotask(() => window.dispatchEvent(new Event(SAME_TAB)));
            return next;
        });
        hub.mark(address, id);
    }, []);
    useEffect(watchHub, []);
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === KEY)
                setRead((previous) => merge(previous, readStored()));
        };
        const onSameTab = () => setRead((previous) => {
            const next = merge(previous, readStored());
            return Object.keys(next).every((address) => next[address] === previous[address]) ? previous : next;
        });
        window.addEventListener("storage", onStorage);
        window.addEventListener(SAME_TAB, onSameTab);
        return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(SAME_TAB, onSameTab); };
    }, []);
    return { read, markRead };
}
