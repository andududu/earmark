export const OPEN_LINK_PANEL = "earmark:open-link-panel";
export type PanelLink = {
    url: string;
    host: string;
    mixed: boolean;
};
export function ownServiceHost(hostname: string): boolean {
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || /\.(ts\.net|local)$/.test(host))
        return true;
    if (/^(fd[0-9a-f]{2}:|::1$)/.test(host))
        return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
    if (!m)
        return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
export function panelLink(href: string, page: {
    href: string;
    origin: string;
    protocol: string;
}): PanelLink | null {
    let url: URL;
    try {
        url = new URL(href, page.href);
    }
    catch {
        return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        return null;
    if (url.origin === page.origin)
        return null;
    if (url.username || url.password)
        return null;
    if (!ownServiceHost(url.hostname))
        return null;
    return { url: url.href, host: url.host, mixed: page.protocol === "https:" && url.protocol === "http:" };
}
