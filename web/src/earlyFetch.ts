type Early = Record<string, {
    at: number;
    res: Promise<Response>;
}>;
const FRESH_MS = 15000;
const box = (): Early => typeof window === "undefined" ? {} : ((window as Window & {
    __earmarkEarly?: Early;
}).__earmarkEarly ??= {});
export function takeEarly(url: string): Promise<Response> | null {
    const early = box(), hit = early[url];
    if (!hit)
        return null;
    delete early[url];
    return performance.now() - hit.at > FRESH_MS ? null : hit.res;
}
export function warmRead(url: string, owner = false) {
    const early = box(), hit = early[url];
    if (hit && performance.now() - hit.at < FRESH_MS)
        return;
    const res = fetch(url, owner ? { method: "GET", credentials: "same-origin", cache: "no-store" } : undefined);
    res.catch(() => { });
    early[url] = { at: performance.now(), res };
}
export function forgetEarly(prefix: string) {
    const early = box();
    for (const url of Object.keys(early))
        if (url.startsWith(prefix))
            delete early[url];
}
