export type PageSkeletonKind = "surface" | "wiki" | "chats" | "messages" | "for-you" | "map";
const WIDTHS = [52, 38, 61, 44, 57, 35, 48, 66];
const line = (width: string, height?: number) => {
    const style = [width && `width:${width}`, height && `height:${height}px`].filter(Boolean).join(";");
    return `<span class="skeleton skel-line" aria-hidden="true"${style ? ` style="${style}"` : ""}></span>`;
};
const lines = (n: number) => `<div class="skel-list skel-list-line">${Array.from({ length: n }, (_, i) => line(`${WIDTHS[i % WIDTHS.length]}%`)).join("")}</div>`;
const rows = (n: number) => `<div class="skel-list skel-list-row">${Array.from({ length: n }, (_, i) => `<span class="skel-row" aria-hidden="true"><span class="skeleton skel-avatar"></span><span class="skel-row-text">${line(`${WIDTHS[i % WIDTHS.length]}%`)}<span class="skeleton skel-line skel-line-sm" style="width:70%"></span></span></span>`).join("")}</div>`;
const bubbles = (n: number) => `<div class="skel-list skel-list-bubble">${Array.from({ length: n }, (_, i) => `<span class="skeleton skel-bubble${i % 3 === 1 ? " skel-bubble-own" : ""}" aria-hidden="true"></span>`).join("")}</div>`;
export const chatColumnSkeleton = `<div class="skel-chat-head" aria-hidden="true"><span class="skel-chat-meta">${line("150px")}</span>${line("55%", 10)}<span class="skeleton skel-line skel-chat-toggle"></span></div>`
    + `<div class="skel-chat-feed">${bubbles(5)}</div>`
    + `<div class="skel-chat-compose" aria-hidden="true"><span class="skel-composer"></span><span class="skeleton skel-line skel-line-sm skel-composer-hint"></span></div>`;
export const chatRows = (n: number) => `<div class="skel-list skel-chat-rows">${Array.from({ length: n }, (_, i) => `<span class="skel-chat-row" aria-hidden="true"><span class="skeleton skel-chat-avatar"></span><span class="skel-row-text">${line(`${WIDTHS[i % WIDTHS.length]}%`)}<span class="skeleton skel-line skel-line-sm" style="width:40%"></span></span></span>`).join("")}</div>`;
const chatPanel = `<div class="skel-chat-panel" aria-hidden="true"><div class="skel-panel-tabs">${line("52px")}${line("78px")}</div>`
    + `<div class="skel-panel-body">${line("70px", 13)}${[0, 1, 2].map(i => `<span class="skel-panel-card">${line("40%")}${line(`${[86, 78, 82][i]}%`, 13)}${line("92%", 10)}${line("64%", 10)}</span>`).join("")}</div></div>`;
export function skeletonParts(kind: PageSkeletonKind): {
    className: string;
    inner: string;
} {
    switch (kind) {
        case "map": return { className: "skel-page skel-map", inner: `<span class="skeleton skel-block" aria-hidden="true"></span>` };
        case "chats": return { className: "skel-page skel-chats", inner: `<div class="skel-chats-side"><span class="skel-search"></span>${line("48px", 10)}${chatRows(8)}</div><div class="skel-chat-col">${chatColumnSkeleton}</div>${chatPanel}` };
        case "messages": return { className: "skel-page team-room", inner: `<div class="chat-sidebar">${lines(10)}</div><div class="skel-chat-main">${rows(7)}</div>` };
        case "for-you": return { className: "skel-page skel-split skel-inbox", inner: `<div class="skel-split-side">${line("30%", 18)}${rows(4)}</div><div class="skel-split-main"></div>` };
        case "wiki": return { className: "wiki-surface skel-page", inner: `<div class="knowledge-page"><div class="knowledge-header">${line("120px", 28)}</div><div class="knowledge-layout"><div class="knowledge-sidebar">${lines(12)}</div><div class="knowledge-content skel-article">${line("40%", 22)}${lines(8)}</div></div></div>` };
        default: return { className: "ops-surface settings-page skel-page", inner: `<div class="section-layout"><div class="section-strip"><div class="section-nav skel-section-nav">${[0, 1, 2, 3].map(() => line("", 34)).join("")}</div></div><div class="section-content">${line("180px", 24)}<div class="skel-cards">${[0, 1, 2].map(() => `<span class="skeleton skel-card" aria-hidden="true"></span>`).join("")}</div></div></div>` };
    }
}
export const SKELETON_ARIA = { role: "status", "aria-busy": "true", "aria-label": "Loading page" } as const;
export function skeletonMarkup(kind: PageSkeletonKind): string {
    const { className, inner } = skeletonParts(kind);
    return `<div class="${className}" role="status" aria-busy="true" aria-label="Loading page">${inner}</div>`;
}
export function skeletonKindForHash(hash: string): PageSkeletonKind {
    const [raw, query = ""] = hash.replace(/^#/, "").split("?");
    const page = raw.toLowerCase(), params = new URLSearchParams(query);
    if (page === "for-you" || params.get("for-you"))
        return "for-you";
    if (["chats", "chat", "terminals", "resident"].includes(page) || (["", "home", "map"].includes(page) && ["chats", "terminals"].includes(params.get("view") ?? "")))
        return "chats";
    if (["channels", "messages"].includes(page) || (["", "home", "map"].includes(page) && params.get("view") === "messages"))
        return "messages";
    if (["wiki", "knowledge"].includes(page))
        return "wiki";
    if (["operations", "ops", "fleet", "jobs", "stats", "status"].includes(page) || page.startsWith("settings"))
        return "surface";
    return "map";
}
export const SHELL_HEADER_CLASS = "topbar workspace-topbar shell-topbar";
export const shellBrand = `<div class="brand"><svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2H2v10l9.3 9.3a1.4 1.4 0 0 0 2 0l8.6-8.6a1.4 1.4 0 0 0 0-2L12 2z"></path><circle cx="7" cy="7" r="1.2"></circle></svg> earmark</div>`;
export const shellHeader = `<header class="${SHELL_HEADER_CLASS}" aria-busy="true">${shellBrand}</header>`;
