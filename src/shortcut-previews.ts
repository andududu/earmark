import { createHash, randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { sniffImage, stripImageMetadata } from "./image-metadata.js";
const BASE = "/api/v1/ledger/shortcuts";
export const PREVIEW_LIMITS = { bytes: 512 * 1024, leaseMs: 60000, refreshMs: 86400000, retryMs: 3600000 } as const;
const CAPTURE_KEY_PREFIX = "ready-v2\0";
const digest = (s: string) => createHash("sha256").update(CAPTURE_KEY_PREFIX + s).digest("hex");
type Row = Record<string, any>;
export class ShortcutPreviewError extends Error {
    constructor(public status: number, public reason: string) { super(reason); }
}
export function ensureShortcutPreviewsSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS shortcut_previews (
    shortcut_id INTEGER PRIMARY KEY, url_key TEXT NOT NULL,
    image BLOB, mime TEXT, revision TEXT, captured_at TEXT,
    next_attempt_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    lease TEXT, lease_machine TEXT, lease_until INTEGER NOT NULL DEFAULT 0);`);
}
export function shortcutPreviewMeta(db: DB, id: number) {
    const r = db.prepare(`SELECT p.revision, p.captured_at FROM shortcut_previews p
    JOIN shortcuts s ON s.id=p.shortcut_id WHERE s.id=? AND s.unpinned_at IS NULL
    AND p.image IS NOT NULL AND p.url_key=?`).get(id, shortcutKey(db, id)) as Row | undefined;
    return r ? { url: `${BASE}/${id}/preview?v=${r.revision}`, revision: r.revision as string, captured_at: r.captured_at as string } : undefined;
}
function shortcutKey(db: DB, id: number): string {
    const s = db.prepare("SELECT url FROM shortcuts WHERE id=?").get(id) as Row | undefined;
    return s ? digest(s.url) : "";
}
export function claimShortcutPreview(db: DB, machine: string, now = Date.now()) {
    return db.transaction(() => {
        db.prepare("DELETE FROM shortcut_previews WHERE shortcut_id NOT IN (SELECT id FROM shortcuts WHERE unpinned_at IS NULL)").run();
        if (db.prepare("SELECT 1 FROM shortcut_previews WHERE lease_until>? LIMIT 1").get(now))
            return null;
        const rows = db.prepare(`SELECT s.id,s.url,p.url_key,p.next_attempt_at,p.lease_until
      FROM shortcuts s LEFT JOIN shortcut_previews p ON p.shortcut_id=s.id
      WHERE s.unpinned_at IS NULL AND COALESCE(s.credential,0)=0 ORDER BY COALESCE(p.next_attempt_at,0),s.id`).all() as Row[];
        const s = rows.find(r => (!r.url_key || r.url_key !== digest(r.url) || r.next_attempt_at <= now) && (!r.lease_until || r.lease_until <= now));
        if (!s)
            return null;
        const key = digest(s.url), lease = randomUUID();
        db.prepare(`INSERT INTO shortcut_previews(shortcut_id,url_key) VALUES (?,?) ON CONFLICT(shortcut_id) DO NOTHING`).run(s.id, key);
        if (s.url_key && s.url_key !== key)
            db.prepare(`UPDATE shortcut_previews SET url_key=?,image=NULL,mime=NULL,revision=NULL,captured_at=NULL WHERE shortcut_id=?`).run(key, s.id);
        db.prepare("UPDATE shortcut_previews SET lease=?,lease_machine=?,lease_until=? WHERE shortcut_id=?").run(lease, machine, now + PREVIEW_LIMITS.leaseMs, s.id);
        return { id: s.id as number, url: s.url as string, key, lease };
    })();
}
export function completeShortcutPreview(db: DB, machine: string, body: Row, now = Date.now()) {
    return db.transaction(() => {
        if (!Number.isSafeInteger(body.id) || body.id < 1 || typeof body.key !== "string" || typeof body.lease !== "string")
            throw new ShortcutPreviewError(400, "invalid_claim");
        const r = db.prepare(`SELECT p.*,s.url,s.unpinned_at FROM shortcut_previews p JOIN shortcuts s ON s.id=p.shortcut_id WHERE p.shortcut_id=?`).get(body.id) as Row | undefined;
        if (!r || r.unpinned_at || r.url_key !== body.key || digest(r.url) !== body.key || r.lease !== body.lease || r.lease_machine !== machine || r.lease_until <= now)
            throw new ShortcutPreviewError(409, "stale_claim");
        if (body.error !== undefined) {
            if (typeof body.error !== "string" || !/^[a-z_]{1,40}$/.test(body.error) || body.image !== undefined)
                throw new ShortcutPreviewError(400, "invalid_error");
            db.prepare(`UPDATE shortcut_previews SET last_error=?,next_attempt_at=?,lease=NULL,lease_machine=NULL,lease_until=0 WHERE shortcut_id=?`)
                .run(body.error, now + PREVIEW_LIMITS.retryMs, body.id);
            return { ok: true as const };
        }
        if (typeof body.image !== "string" || !body.image.length || body.image.length > Math.ceil(PREVIEW_LIMITS.bytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.image))
            throw new ShortcutPreviewError(400, "invalid_image");
        const input = Buffer.from(body.image, "base64"), mime = sniffImage(input);
        if (!mime || input.length > PREVIEW_LIMITS.bytes)
            throw new ShortcutPreviewError(400, "invalid_image");
        let stripped;
        try {
            stripped = stripImageMetadata(input, mime);
        }
        catch {
            throw new ShortcutPreviewError(400, "invalid_image");
        }
        if (stripped.width < 32 || stripped.height < 32 || stripped.width > 1280 || stripped.height > 960 || stripped.bytes.length > PREVIEW_LIMITS.bytes)
            throw new ShortcutPreviewError(400, "image_dimensions");
        const revision = createHash("sha256").update(CAPTURE_KEY_PREFIX).update(stripped.bytes).digest("hex");
        db.prepare(`UPDATE shortcut_previews SET image=?,mime=?,revision=?,captured_at=?,next_attempt_at=?,last_error=NULL,lease=NULL,lease_machine=NULL,lease_until=0 WHERE shortcut_id=?`)
            .run(stripped.bytes, mime, revision, new Date(now).toISOString(), now + PREVIEW_LIMITS.refreshMs, body.id);
        return { ok: true as const };
    })();
}
export function mountShortcutPreviews(app: Hono, db: DB, options: {
    sha256: (s: string) => string;
    ownDevices: () => string[];
    allowed: () => boolean;
}) {
    ensureShortcutPreviewsSchema(db);
    const worker = (c: any): string | null => {
        const auth = c.req.header("authorization") ?? "";
        if (!/^Bearer\s+\S+$/i.test(auth))
            return null;
        const r = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(options.sha256(auth.replace(/^Bearer\s+/i, ""))) as Row | undefined;
        return r && r.name !== "hub" && options.ownDevices().includes(r.name) ? r.name : null;
    };
    app.use(`${BASE}/previews/*`, async (c, next) => {
        if (!worker(c))
            return c.json({ error: "An own capture worker is required." }, 403);
        c.header("Cache-Control", "private, no-store");
        await next();
    });
    app.use(`${BASE}/previews/*`, bodyLimit({ maxSize: Math.ceil(PREVIEW_LIMITS.bytes / 3) * 4 + 2048, onError: c => c.json({ error: "Preview is too large." }, 413) }));
    const respond = (c: any, fn: () => unknown) => {
        try {
            return c.json(fn());
        }
        catch (e) {
            if (e instanceof ShortcutPreviewError)
                return c.json({ error: e.reason }, e.status as ContentfulStatusCode);
            throw e;
        }
    };
    app.post(`${BASE}/previews/claim`, async (c) => {
        const body = await c.req.json().catch(() => null);
        if (body?.version !== 2)
            return c.json({ error: "Capture worker protocol 2 required." }, 400);
        return respond(c, () => ({ claim: options.allowed() ? claimShortcutPreview(db, worker(c)!) : null }));
    });
    app.post(`${BASE}/previews/result`, async (c) => {
        const body = await c.req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body))
            return c.json({ error: "Send a preview result." }, 400);
        return respond(c, () => completeShortcutPreview(db, worker(c)!, body));
    });
    app.get(`${BASE}/:id/preview`, c => {
        c.header("Cache-Control", "private, no-store");
        c.header("X-Content-Type-Options", "nosniff");
        c.header("Content-Security-Policy", "default-src 'none'; sandbox");
        if (c.req.header("authorization") && !/^Basic\s/i.test(c.req.header("authorization")!))
            return c.json({ error: "Owner login required." }, 403);
        if (!cookieUser(c, db) && !basicUser(c, db))
            return c.json({ error: "Owner login required." }, 401);
        const id = c.req.param("id");
        if (!/^[1-9]\d*$/.test(id))
            return c.notFound();
        const r = db.prepare(`SELECT p.*,s.url FROM shortcut_previews p JOIN shortcuts s ON s.id=p.shortcut_id
      WHERE s.id=? AND s.unpinned_at IS NULL AND p.image IS NOT NULL`).get(Number(id)) as Row | undefined;
        if (!r || r.url_key !== digest(r.url) || (c.req.query("v") && c.req.query("v") !== r.revision))
            return c.notFound();
        c.header("Content-Type", r.mime);
        return c.body(new Uint8Array(r.image));
    });
}
