import { useCallback, useEffect, useRef, useState } from "react";
import usePageVisible from "./components/usePageVisible";
type Entry = {
    data?: unknown;
    at: number;
    inflight?: Promise<unknown>;
};
const entries = new Map<string, Entry>();
export const READ_TIMEOUT_MS = 20000;
export class ReadTimeout extends Error {
    constructor() { super("The hub didn't answer in time."); }
}
export function readShared<T>(key: string, load: (signal: AbortSignal) => Promise<T>, maxAgeMs = 0, timeoutMs = READ_TIMEOUT_MS): Promise<T> {
    let entry = entries.get(key);
    if (!entry) {
        entry = { at: 0 };
        entries.set(key, entry);
    }
    if (entry.inflight)
        return entry.inflight as Promise<T>;
    if (entry.data !== undefined && Date.now() - entry.at < maxAgeMs)
        return Promise.resolve(entry.data as T);
    const current = entry;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new ReadTimeout()); }, timeoutMs); });
    const request: Promise<T> = Promise.race([load(abort.signal), expired]).then(data => {
        current.data = data;
        current.at = Date.now();
        return data;
    }).finally(() => { clearTimeout(timer); if (current.inflight === request)
        current.inflight = undefined; });
    current.inflight = request;
    return request;
}
export const lastKnown = <T,>(key: string): T | undefined => entries.get(key)?.data as T | undefined;
export function forget(key?: string) {
    if (key === undefined)
        entries.clear();
    else
        entries.delete(key);
}
export interface LiveRead<T> {
    data: T | undefined;
    error: unknown;
    loading: boolean;
    refresh: () => Promise<T | undefined>;
}
export function useLiveRead<T>(key: string, load: (signal: AbortSignal) => Promise<T>, { active = true, everyMs = 15000, maxAgeMs = 0 }: {
    active?: boolean;
    everyMs?: number;
    maxAgeMs?: number;
} = {}): LiveRead<T> {
    const live = usePageVisible(active);
    const [state, setState] = useState<{
        key: string;
        data: T | undefined;
        error: unknown;
    }>(() => ({ key, data: lastKnown<T>(key), error: null }));
    const loader = useRef(load);
    loader.current = load;
    const read = useCallback(async (age: number) => {
        try {
            const data = await readShared(key, signal => loader.current(signal), age);
            setState({ key, data, error: null });
            return data;
        }
        catch (error) {
            setState(old => ({ key, data: old.key === key ? old.data : lastKnown<T>(key), error }));
            return undefined;
        }
    }, [key]);
    useEffect(() => {
        if (!live)
            return;
        void read(maxAgeMs);
        const timer = setInterval(() => void read(maxAgeMs), everyMs);
        return () => clearInterval(timer);
    }, [live, read, everyMs, maxAgeMs]);
    const current = state.key === key ? state : { key, data: lastKnown<T>(key), error: null };
    return { data: current.data, error: current.error, loading: current.data === undefined && !current.error, refresh: useCallback(() => read(0), [read]) };
}
