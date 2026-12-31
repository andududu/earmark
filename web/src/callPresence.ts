import { useSyncExternalStore } from "react";
export interface CallPresence {
    live: boolean;
}
const NONE: CallPresence = { live: false };
let last: CallPresence = NONE;
const read = (): CallPresence => {
    if (typeof document === "undefined")
        return NONE;
    const live = document.documentElement.dataset.assistantCall === "live";
    if (live !== last.live)
        last = { live };
    return last;
};
const subscribe = (listener: () => void) => {
    if (typeof window === "undefined")
        return () => { };
    window.addEventListener("assistant-call", listener);
    return () => window.removeEventListener("assistant-call", listener);
};
export const useCallPresence = () => useSyncExternalStore(subscribe, read, read);
export const callRoute = (chat: string) => `${chat}${chat.includes("?") ? "&" : "?"}call=1`;
