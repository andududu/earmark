import { lookup as dnsLookup } from "node:dns/promises";
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
export const PREVIEW_CAPTURE = { width: 960, height: 600, imageBytes: 512 * 1024, resourceBytes: 5 * 1024 * 1024,
    totalBytes: 20 * 1024 * 1024, requests: 64, requestMs: 6000, totalMs: 15000 } as const;
type Address = {
    address: string;
    family: number;
};
type Lookup = (hostname: string) => Promise<Address[]>;
type Transport = (url: URL, options: RequestOptions, receive: (response: IncomingMessage) => void) => ClientRequest;
type CaptureBudget = {
    requests: number;
    bytes: number;
    exceeded?: boolean;
};
type ResourceOptions = {
    lookup?: Lookup;
    transport?: Transport;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    budget?: CaptureBudget;
};
export type PreviewResource = {
    status: number;
    headers: Record<string, string>;
    body: Buffer;
};
const hostnameOf = (hostname: string) => hostname.toLowerCase().replace(/^\[|\]$/g, "");
function ipv6(address: string): bigint | null {
    let text = hostnameOf(address);
    if (text.includes("%") || isIP(text) !== 6)
        return null;
    if (text.includes(".")) {
        const last = text.lastIndexOf(":"), octets = text.slice(last + 1).split(".").map(Number);
        text = text.slice(0, last + 1) + ((octets[0] << 8) | octets[1]).toString(16) + ":" + ((octets[2] << 8) | octets[3]).toString(16);
    }
    const halves = text.split("::"), left = halves[0] ? halves[0].split(":") : [], right = halves[1] ? halves[1].split(":") : [];
    const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
    if (parts.length !== 8)
        return null;
    return parts.reduce((n, part) => (n << 16n) | BigInt(parseInt(part, 16)), 0n);
}
type AddressKind = "public" | "private" | "tailnet" | "loopback" | "blocked";
function addressKind(address: string): AddressKind {
    const ip = hostnameOf(address);
    if (isIP(ip) === 4) {
        const [a, b, c] = ip.split(".").map(Number);
        if (ip === "100.100.100.200" || ip === "168.63.129.16")
            return "blocked";
        if (a === 0 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
            (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
            return "blocked";
        if (a === 127)
            return "loopback";
        if (a === 100 && b >= 64 && b <= 127)
            return "tailnet";
        if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
            return "private";
        return "public";
    }
    const n = ipv6(ip);
    if (n === null || n === 0n)
        return "blocked";
    if (n === 0xfd000ec2000000000000000000000254n)
        return "blocked";
    if (n === 1n)
        return "loopback";
    if (n >> 32n === 0xffffn) {
        const v = Number(n & 0xffffffffn);
        return addressKind(`${v >>> 24}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`);
    }
    if (n >> 80n === 0xfd7a115ca1e0n)
        return "tailnet";
    if (n >> 121n === 0x7en)
        return "private";
    if (n >> 118n === 0x3fan || n >> 120n === 0xffn || n >> 96n === 0x20010db8n)
        return "blocked";
    return n >> 125n === 1n ? "public" : "blocked";
}
export function previewAddressAllowed(hostname: string, address: string): boolean {
    const host = hostnameOf(hostname), ip = hostnameOf(address), kind = addressKind(ip);
    if (kind === "blocked")
        return false;
    if (isIP(host)) {
        const same = isIP(host) === 6 ? ipv6(host) === ipv6(ip) : host === ip;
        return same;
    }
    if (host === "localhost")
        return kind === "loopback";
    if (host.endsWith(".ts.net"))
        return kind === "tailnet";
    if (host.endsWith(".local"))
        return kind === "private";
    return kind === "public";
}
export function previewLoopbackHost(hostname: string): boolean {
    const host = hostnameOf(hostname);
    return host === "localhost" || addressKind(host) === "loopback";
}
export async function resolvePreviewAddress(url: URL, lookup: Lookup = host => dnsLookup(host, { all: true, verbatim: true }), timeoutMs: number = PREVIEW_CAPTURE.requestMs): Promise<Address> {
    const host = hostnameOf(url.hostname);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([
        lookup(host), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("preview_dns_timeout")), Math.max(1, Math.min(timeoutMs, PREVIEW_CAPTURE.requestMs))); }),
    ]).finally(() => { if (timer)
        clearTimeout(timer); });
    if (!addresses.length || addresses.some(a => !previewAddressAllowed(host, a.address) || isIP(hostnameOf(a.address)) !== a.family))
        throw new Error("preview_address_refused");
    return addresses[0];
}
function checkedUrl(raw: string): URL {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
        throw new Error("preview_url_refused");
    return url;
}
export function previewRequestHeaders(headers: Record<string, string>): Record<string, string> {
    const safe: Record<string, string> = { "accept-encoding": "identity" };
    for (const [key, value] of Object.entries(headers)) {
        if (["accept", "accept-language", "content-type", "user-agent", "range"].includes(key.toLowerCase()))
            safe[key.toLowerCase()] = value;
    }
    return safe;
}
export async function fetchPreviewResource(savedUrl: string, resourceUrl: string, method: string, headers: Record<string, string> = {}, options: ResourceOptions = {}): Promise<PreviewResource> {
    if (options.budget && ++options.budget.requests > PREVIEW_CAPTURE.requests) {
        options.budget.exceeded = true;
        throw new Error("preview_budget_exceeded");
    }
    const saved = checkedUrl(savedUrl), url = checkedUrl(resourceUrl);
    if (saved.origin !== url.origin || !["GET", "HEAD"].includes(method))
        throw new Error("preview_request_refused");
    const address = await resolvePreviewAddress(url, options.lookup);
    if (options.signal?.aborted)
        throw new Error("preview_timeout");
    const transport: Transport = options.transport ?? ((target, init, receive) => (target.protocol === "https:" ? https : http).request(target, init, receive));
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (error?: Error, value?: PreviewResource) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
            error ? reject(error) : resolve(value!);
        };
        const req = transport(url, {
            method, headers: previewRequestHeaders(headers), agent: false, family: address.family,
            lookup: ((_host: string, lookupOptions: {
                all?: boolean;
            }, callback: (...args: any[]) => void) => {
                if (lookupOptions?.all)
                    callback(null, [address]);
                else
                    callback(null, address.address, address.family);
            }) as RequestOptions["lookup"],
        }, response => {
            const status = response.statusCode ?? 502;
            if (status >= 300 && status < 400) {
                response.destroy();
                finish(new Error("preview_redirect_refused"));
                return;
            }
            const encoding = response.headers["content-encoding"];
            if (encoding && encoding !== "identity") {
                response.destroy();
                finish(new Error("preview_encoding_refused"));
                return;
            }
            const length = Number(response.headers["content-length"]);
            const limit = Math.min(options.maxBytes ?? PREVIEW_CAPTURE.resourceBytes, PREVIEW_CAPTURE.resourceBytes);
            if (Number.isFinite(length) && length > limit) {
                response.destroy();
                finish(new Error("preview_resource_too_large"));
                return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", chunk => {
                size += chunk.length;
                if (options.budget)
                    options.budget.bytes += chunk.length;
                if (options.budget && options.budget.bytes > PREVIEW_CAPTURE.totalBytes) {
                    options.budget.exceeded = true;
                    response.destroy();
                    finish(new Error("preview_budget_exceeded"));
                }
                else if (size > limit) {
                    response.destroy();
                    finish(new Error("preview_resource_too_large"));
                }
                else
                    chunks.push(Buffer.from(chunk));
            });
            response.on("error", () => finish(new Error("preview_resource_failed")));
            response.on("end", () => {
                const safe: Record<string, string> = {};
                for (const key of ["content-type", "content-encoding", "cache-control", "content-range", "accept-ranges"]) {
                    const value = response.headers[key];
                    if (typeof value === "string")
                        safe[key] = value;
                }
                safe["content-security-policy"] = "worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; connect-src 'self'";
                finish(undefined, { status, headers: safe, body: Buffer.concat(chunks) });
            });
        });
        const abort = () => { req.destroy(); finish(new Error("preview_timeout")); };
        const timer = setTimeout(abort, Math.min(options.timeoutMs ?? PREVIEW_CAPTURE.requestMs, PREVIEW_CAPTURE.requestMs));
        req.on("error", () => finish(new Error("preview_resource_failed")));
        options.signal?.addEventListener("abort", abort, { once: true });
        req.end();
    });
}
export type ShortcutCaptureOptions = {
    allowed?: () => boolean;
    executablePath?: string;
    timeoutMs?: number;
};
async function isolatedBrowser(timeout: number, executablePath?: string) {
    const { chromium } = await import("playwright-core");
    const home = await mkdtemp(path.join(tmpdir(), "earmark-shortcut-preview-"));
    try {
        const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
            executablePath: executablePath ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", timeout,
            env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_GB.UTF-8" },
            args: ["--disable-quic", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-blink-features=WebTransport"] });
        return { browser, close: async () => { try {
                await browser.close();
            }
            finally {
                await rm(home, { recursive: true, force: true });
            } } };
    }
    catch (error) {
        await rm(home, { recursive: true, force: true });
        throw error;
    }
}
export async function captureShortcutPage(url: string, options: ShortcutCaptureOptions = {}): Promise<Buffer> {
    const started = Date.now(), timeout = Math.min(options.timeoutMs ?? PREVIEW_CAPTURE.totalMs, PREVIEW_CAPTURE.totalMs);
    const remaining = () => Math.max(1, timeout - (Date.now() - started));
    checkedUrl(url);
    await resolvePreviewAddress(new URL(url), undefined, remaining());
    const abort = new AbortController();
    const budget: CaptureBudget = { requests: 0, bytes: 0 };
    const isolated = await isolatedBrowser(remaining(), options.executablePath), { browser } = isolated;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capture = async () => {
        const context = await browser.newContext({ viewport: { width: PREVIEW_CAPTURE.width, height: PREVIEW_CAPTURE.height }, deviceScaleFactor: 1,
            colorScheme: "light", serviceWorkers: "block", acceptDownloads: false, permissions: [] });
        await context.routeWebSocket("**/*", socket => socket.close());
        await context.addInitScript(() => {
            for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
                try {
                    Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
                }
                catch { }
            }
        });
        await context.route("**/*", async (route) => {
            if (options.allowed && !options.allowed()) {
                await route.abort("blockedbyclient");
                return;
            }
            try {
                const request = route.request();
                const response = await fetchPreviewResource(url, request.url(), request.method(), request.headers(), { signal: abort.signal, budget });
                await route.fulfill({ status: response.status, headers: response.headers, body: response.body });
            }
            catch {
                await route.abort("blockedbyclient").catch(() => undefined);
            }
        });
        const page = await context.newPage();
        context.on("page", popup => { if (popup !== page)
            void popup.close().catch(() => undefined); });
        page.on("dialog", dialog => void dialog.dismiss());
        const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
        if (!response || !response.ok())
            throw new Error("preview_page_unavailable");
        await page.waitForTimeout(900);
        if (budget.exceeded)
            throw new Error("preview_budget_exceeded");
        if (await page.locator('input[type="password"]').count())
            throw new Error("preview_login_required");
        await page.waitForFunction(String.raw `(() => {
      if ((document.body?.innerText ?? "").replace(/\s/g, "").length >= 12) return true;
      return [...document.querySelectorAll("img,canvas,svg,video")].some(el => {
        const box = el.getBoundingClientRect(), style = getComputedStyle(el);
        if (box.width < 80 || box.height < 60 || box.bottom <= 0 || box.top >= innerHeight || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
        if (el instanceof HTMLImageElement) return el.complete && el.naturalWidth >= 80;
        if (el instanceof HTMLVideoElement) return el.readyState >= 2;
        return true;
      });
    })()`, undefined, { timeout: Math.min(3000, remaining()) }).catch(() => { throw new Error("preview_not_ready"); });
        if (budget.exceeded)
            throw new Error("preview_budget_exceeded");
        if (await page.locator('input[type="password"]').count())
            throw new Error("preview_login_required");
        const image = await page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled", timeout });
        if (budget.exceeded)
            throw new Error("preview_budget_exceeded");
        if (await page.locator('input[type="password"]').count())
            throw new Error("preview_login_required");
        if (image.length > PREVIEW_CAPTURE.imageBytes)
            throw new Error("preview_image_too_large");
        return image;
    };
    try {
        return await Promise.race([capture(), new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => { abort.abort(); reject(new Error("preview_timeout")); }, remaining());
            })]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
        abort.abort();
        await isolated.close();
    }
}
export async function captureShortcutDocument(title: string, body: string, options: ShortcutCaptureOptions = {}): Promise<Buffer> {
    const started = Date.now(), timeout = Math.min(options.timeoutMs ?? PREVIEW_CAPTURE.totalMs, PREVIEW_CAPTURE.totalMs);
    const remaining = () => Math.max(1, timeout - (Date.now() - started));
    const isolated = await isolatedBrowser(remaining(), options.executablePath), { browser } = isolated;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const capture = async () => {
            const context = await browser.newContext({ viewport: { width: PREVIEW_CAPTURE.width, height: PREVIEW_CAPTURE.height }, deviceScaleFactor: 1,
                javaScriptEnabled: false, serviceWorkers: "block", acceptDownloads: false, permissions: [] });
            await context.route("**/*", route => route.abort("blockedbyclient"));
            await context.routeWebSocket("**/*", socket => socket.close());
            const page = await context.newPage();
            const escaped = (text: string) => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
            const html = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>html{background:#f5f4f0;color:#242820;font:20px/1.5 -apple-system,BlinkMacSystemFont,Arial,sans-serif}body{margin:0;padding:52px 64px}small{color:#687062;font-size:16px}h1{margin:16px 0 28px;font-size:38px;line-height:1.2}pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}</style></head><body><small>Earmark · Wiki</small><h1>' + escaped(String(title).slice(0, 80)) + '</h1><pre>' + escaped(String(body).slice(0, 12000)) + '</pre></body></html>';
            await page.setContent(html, { waitUntil: "domcontentloaded", timeout });
            const image = await page.screenshot({ type: "jpeg", quality: 65, fullPage: false, animations: "disabled", timeout });
            if (image.length > PREVIEW_CAPTURE.imageBytes)
                throw new Error("preview_image_too_large");
            return image;
        };
        return await Promise.race([capture(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("preview_timeout")), remaining()); })]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
        await isolated.close();
    }
}
