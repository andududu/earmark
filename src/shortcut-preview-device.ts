import fs from "node:fs";
const BASE = "/api/v1/ledger/shortcuts/previews";
let running = false;
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export function shortcutWikiPath(raw: string, hubUrl: string): string | null {
    try {
        const url = raw.startsWith("#") ? new URL(raw, hubUrl) : new URL(raw);
        if (url.origin !== new URL(hubUrl).origin || !/^#(?:wiki|knowledge)\?/.test(url.hash))
            return null;
        const p = new URLSearchParams(url.hash.slice(url.hash.indexOf("?") + 1)).get("path");
        return p && p.length <= 500 ? p : null;
    }
    catch {
        return null;
    }
}
export async function runShortcutPreviewPass(hubUrl: string, token: string, allowed: () => boolean = () => false) {
    if (!allowed() || running || process.platform !== "darwin" || !fs.existsSync(CHROME))
        return;
    running = true;
    const request = async (path: string, body?: unknown) => {
        const response = await fetch(new URL(path, hubUrl), { method: body === undefined ? "GET" : "POST", redirect: "error",
            headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
        if (!response.ok)
            throw new Error("hub_read");
        return response.json();
    };
    try {
        const { claim } = await request(`${BASE}/claim`, { version: 2 }) as {
            claim: null | {
                id: number;
                url: string;
                key: string;
                lease: string;
            };
        };
        if (!claim)
            return;
        let result: {
            image: string;
        } | {
            error: string;
        };
        try {
            const { captureShortcutPage, captureShortcutDocument, previewLoopbackHost } = await import("./shortcut-preview-capture.js");
            const wiki = shortcutWikiPath(claim.url, hubUrl);
            let image: Buffer;
            if (wiki) {
                const page = await request(`/api/v1/ledger/knowledge/page?path=${encodeURIComponent(wiki)}`) as {
                    title: string;
                    body: string;
                };
                if (typeof page.body !== "string")
                    throw new Error("wiki_unavailable");
                image = await captureShortcutDocument(page.title, page.body, { executablePath: CHROME });
            }
            else {
                if (claim.url.startsWith("#") || new URL(claim.url).origin === new URL(hubUrl).origin)
                    throw new Error("owner_page");
                const host = new URL(claim.url).hostname.replace(/^\[|\]$/g, "");
                if (previewLoopbackHost(host))
                    throw new Error("local_page");
                image = await captureShortcutPage(claim.url, { executablePath: CHROME, allowed });
            }
            result = { image: image.toString("base64") };
        }
        catch {
            result = { error: "capture_unavailable" };
        }
        await request(`${BASE}/result`, { id: claim.id, key: claim.key, lease: claim.lease, ...result });
        console.log(`earmark shortcut preview: id=${claim.id} ${"image" in result ? "cached" : "unavailable"}`);
    }
    catch {
        console.error("earmark shortcut preview: worker pass unavailable");
    }
    finally {
        running = false;
    }
}
