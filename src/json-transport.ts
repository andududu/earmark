import type { Context, Next } from "hono";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
const gzipAsync = promisify(gzip);
const MIN_COMPRESS = 1024;
const REVALIDATE = "private, no-cache";
const CSRF_KEY = Buffer.from('"csrf');
export async function jsonTransport(c: Context, next: Next): Promise<void> {
    if (!c.req.path.startsWith("/api/"))
        return next();
    await next();
    const res = c.res;
    if (!res.body || res.headers.has("content-encoding"))
        return;
    if (!/^application\/json\b/i.test(res.headers.get("content-type") ?? ""))
        return;
    const body = new Uint8Array(await res.arrayBuffer());
    const cacheControl = res.headers.get("cache-control") ?? "";
    let tag: string | null = null;
    if (c.req.method === "GET" && res.status === 200 && !/no-store/i.test(cacheControl)) {
        tag = `W/"${createHash("sha1").update(body).digest("base64url")}"`;
        if (matches(c.req.header("if-none-match"), tag)) {
            c.res = new Response(null, { status: 304, headers: res.headers });
            c.res.headers.delete("content-length");
            c.res.headers.delete("content-type");
            c.res.headers.set("etag", tag);
            if (!cacheControl)
                c.res.headers.set("cache-control", REVALIDATE);
            return;
        }
    }
    const compress = body.length >= MIN_COMPRESS && /\bgzip\b/i.test(c.req.header("accept-encoding") ?? "") && !carriesCsrf(body);
    const payload = compress ? new Uint8Array(await gzipAsync(body, { level: 6 })) : body;
    c.res = new Response(payload, { status: res.status, statusText: res.statusText, headers: res.headers });
    c.res.headers.set("content-length", String(payload.length));
    if (tag) {
        c.res.headers.set("etag", tag);
        if (!cacheControl)
            c.res.headers.set("cache-control", REVALIDATE);
    }
    if (compress) {
        c.res.headers.set("content-encoding", "gzip");
        c.res.headers.append("vary", "accept-encoding");
    }
}
function matches(header: string | undefined, tag: string): boolean {
    if (!header)
        return false;
    return header.split(",").some(candidate => {
        const value = candidate.trim();
        return value === "*" || value === tag || `W/${value}` === tag;
    });
}
function carriesCsrf(body: Uint8Array): boolean {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes(CSRF_KEY);
}
