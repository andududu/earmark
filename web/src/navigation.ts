import { useEffect } from "react";
import { navigationHash, normalizeHash } from "./homeRoute";
const ROOT = "earmark:navigation-root";
const remembered = new Map<string, string>();
export function destination(hash: string): string {
    const route = normalizeHash(hash), [page, query] = route.split("?");
    if (page === "#operations")
        return `${page}?section=${new URLSearchParams(query).get("section") || "devices"}`;
    return page.startsWith("#settings/") ? "#settings" : page;
}
export function rememberDestination(hash: string) {
    const route = navigationHash(hash);
    remembered.set(destination(route), route);
}
export function scrollPageTop() {
    window.scrollTo({ top: 0, behavior: "instant" });
    for (const el of document.querySelectorAll<HTMLElement>("[data-navigation-scroll]")) {
        if (el.getClientRects().length && !el.closest("[hidden]"))
            el.scrollTo({ top: 0, behavior: "instant" });
    }
}
export function navigateDestination(href: string) {
    const root = navigationHash(href), current = navigationHash(window.location.hash);
    const active = destination(root) === destination(current);
    rememberDestination(current);
    window.location.hash = active ? root : remembered.get(destination(root)) || root;
    if (active) {
        window.dispatchEvent(new CustomEvent(ROOT, { detail: root }));
        requestAnimationFrame(scrollPageTop);
    }
}
export function useNavigationRoot(root: string, reset: () => void) {
    useEffect(() => {
        const changed = (event: Event) => { if (destination((event as CustomEvent<string>).detail) === destination(root))
            reset(); };
        window.addEventListener(ROOT, changed);
        return () => window.removeEventListener(ROOT, changed);
    }, [root, reset]);
}
