const steps = new Set(["owner_filter", "search", "page_recent", "page", "context", "extras",
    "inbox_scope", "inbox_read"] as const);
export type RequestStep = typeof steps extends Set<infer T> ? T : never;
const scopes = new Set(["all", "general", "channel", "project", "machine", "agent", "session", "dm"] as const);
export type RequestScope = typeof scopes extends Set<infer T> ? T : never;
const views = new Set(["history", "conversation", "attention", "other"] as const);
export type RequestView = typeof views extends Set<infer T> ? T : never;
const flags = ["search", "context", "older", "newer"] as const;
export type RequestFlag = typeof flags[number];
const callers = new Set(["machine", "owner"] as const);
export type RequestCaller = typeof callers extends Set<infer T> ? T : never;
const counts = new Set(["page_rows", "context_rows"] as const);
export type RequestCount = typeof counts extends Set<infer T> ? T : never;
type Observer = {
    shape: (label: string) => void;
    step: (label: RequestStep) => (() => void) | undefined;
    count: (label: RequestCount, value: number) => void;
    reader?: (label: string) => void;
};
let observer: Observer | undefined;
export function observeRequestDetails(value: Observer): () => void {
    observer = value;
    return () => { if (observer === value)
        observer = undefined; };
}
export function requestShapeLabel(shape: {
    scope: RequestScope;
    view: RequestView;
    flags: RequestFlag[];
    caller: RequestCaller;
}): string {
    const scope = scopes.has(shape.scope) ? shape.scope : "all", view = views.has(shape.view) ? shape.view : "other";
    const caller = callers.has(shape.caller) ? shape.caller : "owner";
    const set = flags.filter(flag => shape.flags.includes(flag));
    return `${scope}/${view}${set.map(flag => `+${flag}`).join("")} by ${caller}`;
}
export function requestShape(shape: Parameters<typeof requestShapeLabel>[0]): void {
    try {
        if (observer)
            observer.shape(requestShapeLabel(shape));
    }
    catch { }
}
export function requestCount(label: RequestCount, value: number): void {
    if (!counts.has(label) || !Number.isSafeInteger(value) || value < 0)
        return;
    try {
        observer?.count(label, value);
    }
    catch { }
}
export function requestStep<T>(label: RequestStep, work: () => T): T {
    let restore: (() => void) | undefined;
    if (steps.has(label)) {
        try {
            restore = observer?.step(label);
        }
        catch { }
    }
    try {
        return work();
    }
    finally {
        try {
            restore?.();
        }
        catch { }
    }
}
export function requestReaderLabel(handle: string | null | undefined, consumer: string | null | undefined): string {
    if (handle && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(handle))
        return handle;
    const session = /^session:([0-9A-Za-z-]{8})/.exec(consumer ?? "");
    if (session)
        return `session:${session[1]}`;
    if (/^access-token:\d+$/.test(consumer ?? ""))
        return "guest";
    return "unknown";
}
export function requestReader(handle: string | null | undefined, consumer: string | null | undefined): void {
    try {
        observer?.reader?.(requestReaderLabel(handle, consumer));
    }
    catch { }
}
