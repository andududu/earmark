import { useEffect, useState } from "react";
type Space = {
    total: number;
    available: number;
};
export type DeviceCapacity = {
    name: string;
    cores: number;
    cpu: number | null;
    ram: Space;
    disks: Space[];
    gpu: number | null;
    gpuCores: number | null;
    temperature: number | null;
};
export interface Vitals {
    capacity?: DeviceCapacity[];
    lastEvent: string | null;
    active: number;
    burnHour: number;
    spendToday: number;
    unassigned: number;
    attention: number;
    lastMessageId: number;
    deviceRevision: number;
    runtimeRevision?: number;
    updatesRevision?: number;
}
type Listener = (vitals: Vitals | null) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let latest: Vitals | null = null;
function publish(vitals: Vitals | null) {
    latest = vitals;
    for (const listener of [...listeners])
        listener(vitals);
}
function connect() {
    source = new EventSource("/api/v1/stream");
    source.onmessage = (e) => {
        try {
            const v = JSON.parse(e.data);
            publish(v);
        }
        catch {
        }
    };
    source.onerror = () => {
        source?.close();
        source = null;
        publish(null);
        retry = setTimeout(() => { retry = null; connect(); }, 5000);
    };
}
function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    if (!source && !retry)
        connect();
    return () => {
        listeners.delete(listener);
        if (listeners.size)
            return;
        source?.close();
        source = null;
        if (retry) {
            clearTimeout(retry);
            retry = null;
        }
        latest = null;
    };
}
export function useVitals(): Vitals | null {
    const [vitals, setVitals] = useState<Vitals | null>(latest);
    useEffect(() => subscribe(setVitals), []);
    return vitals;
}
export function useDeviceRevision(): number | null {
    return useFrameNumber("deviceRevision");
}
export function useUpdatesRevision(): number | null {
    return useFrameNumber("updatesRevision");
}
export function useRuntimeRevision(): number | null {
    return useFrameNumber("runtimeRevision");
}
export function useLedgerRevision(): number | null {
    return useFrameNumber("lastMessageId");
}
function useFrameNumber(field: "lastMessageId" | "deviceRevision" | "runtimeRevision" | "updatesRevision"): number | null {
    const read = (vitals: Vitals | null) => vitals && typeof vitals[field] === "number" ? vitals[field] : null;
    const [value, setValue] = useState<number | null>(read(latest));
    useEffect(() => subscribe((vitals) => setValue((previous) => {
        const next = read(vitals);
        return next === previous ? previous : next;
    })), []);
    return value;
}
