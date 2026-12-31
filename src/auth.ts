import { revocableResponse } from "./response-lifetime.js";
import type { Hono } from "hono";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";
import { allowedBrowserOrigins, publicBrowserOrigin, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { firstAccountSetup, type FirstAccountSetup } from "./first-account.js";
const COOKIE = "earmark_session";
const SESSION_DAYS = 30;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL
);
`;
const sessionListeners = new WeakMap<DB, Set<() => void>>();
export function onAuthSessionsChanged(db: DB, listener: () => void): () => void {
    let listeners = sessionListeners.get(db);
    if (!listeners)
        sessionListeners.set(db, listeners = new Set());
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
function sessionsChanged(db: DB): void { for (const listener of sessionListeners.get(db) ?? [])
    listener(); }
function hashPassword(pw: string): string {
    const salt = randomBytes(16).toString("hex");
    return `${salt}$${scryptSync(pw, salt, 32).toString("hex")}`;
}
function verifyPassword(pw: string, stored: string): boolean {
    const [salt, hash] = stored.split("$");
    if (!salt || !hash)
        return false;
    try {
        return timingSafeEqual(scryptSync(pw, salt, 32), Buffer.from(hash, "hex"));
    }
    catch {
        return false;
    }
}
function sha256hex(s: string): string {
    return createHash("sha256").update(s).digest("hex");
}
export function usersExist(db: DB): boolean {
    return !!db.prepare("SELECT id FROM users LIMIT 1").get();
}
export function initializeAuth(db: DB): void { db.exec(SCHEMA); }
export function legacyHubLogin(db: DB, authorization: string, password: string | null): boolean {
    if (!password || !authorization.startsWith("Basic "))
        return false;
    try {
        if (usersExist(db))
            return false;
        const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
        const separator = decoded.indexOf(":");
        if (separator < 0)
            return false;
        const digest = (text: string) => createHash("sha256").update(text).digest();
        return timingSafeEqual(digest(decoded.slice(separator + 1)), digest(password));
    }
    catch {
        return false;
    }
}
export function cookieUser(c: any, db: DB): {
    id: number;
    username: string;
} | null {
    const cookies = String(c.req.header("cookie") ?? "");
    const m = cookies.match(new RegExp(`${COOKIE}=([a-f0-9]{48,64})`));
    if (!m)
        return null;
    const row = db
        .prepare(`SELECT u.id, u.username FROM auth_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
        .get(sha256hex(m[1])) as {
        id: number;
        username: string;
    } | undefined;
    return row ?? null;
}
export function basicUser(c: any, db: DB): {
    id: number;
    username: string;
} | null {
    const auth = String(c.req.header("authorization") ?? "");
    if (!auth.startsWith("Basic "))
        return null;
    try {
        const [username, ...rest] = Buffer.from(auth.slice(6), "base64").toString("utf8").split(":");
        const pw = rest.join(":");
        const row = db.prepare("SELECT id, username, pass_hash FROM users WHERE username = ?").get(username) as {
            id: number;
            username: string;
            pass_hash: string;
        } | undefined;
        if (row && verifyPassword(pw, row.pass_hash))
            return { id: row.id, username: row.username };
    }
    catch {
    }
    return null;
}
function issueSession(c: any, db: DB, userId: number, secure: boolean): void {
    const token = randomBytes(28).toString("hex");
    const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    db.prepare("INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?,?,?)").run(sha256hex(token), userId, expires);
    db.prepare("DELETE FROM auth_sessions WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')").run();
    c.header("set-cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure ? "; Secure" : ""}`);
}
export function mountAuth(app: Hono, db: DB, originPolicy: () => BrowserOriginPolicy = () => ({ port: 4747 }), setup?: FirstAccountSetup, setupManaged = false): void {
    initializeAuth(db);
    app.use("*", async (c, next) => {
        const user = cookieUser(c, db);
        await next();
        if (!user || c.res.headers.has("set-cookie"))
            return;
        if (!cookieUser(c, db)) {
            void c.res.body?.cancel().catch(() => { });
            c.res = c.json({ error: "This sign-in ended. Sign in again." }, 401);
            return;
        }
        if (c.req.method === "HEAD")
            return;
        c.res = revocableResponse(c.res, end => onAuthSessionsChanged(db, () => { if (!cookieUser(c, db))
            end(); }));
    });
    const first = setup ?? firstAccountSetup(() => usersExist(db));
    app.get("/api/v1/auth/browser-origin", c => { c.header("Cache-Control", "no-store"); return c.json({ publicOrigin: publicBrowserOrigin(originPolicy().publicOrigin) }); });
    app.use("/api/v1/auth/*", async (c, next) => {
        const policy = originPolicy(), hostnames = allowedBrowserOrigins(policy).map(o => new URL(o).hostname);
        if (hostnames.length) {
            const target = new URL(c.req.url).hostname;
            let claimed: string | null = null;
            try {
                claimed = new URL("http://" + (c.req.header("host") ?? "")).hostname;
            }
            catch { }
            if ((hostnames.includes(claimed ?? "") || hostnames.includes(target)) && verifiedBrowserOrigin(c, policy)?.secure !== true)
                return c.json({ error: "Use the verified HTTPS dashboard for this hostname." }, 403);
        }
        await next();
    });
    const secure = (c: any) => verifiedBrowserOrigin(c, originPolicy())?.secure === true;
    app.get("/api/v1/auth/status", (c) => {
        const u = cookieUser(c, db);
        return c.json({ usersExist: usersExist(db), authenticated: !!u, username: u?.username ?? null, ...(setupManaged ? { setupManaged: true } : {}) });
    });
    app.post("/api/v1/auth/register", async (c) => {
        if (usersExist(db))
            return c.json({ error: "registration is closed — an account already exists" }, 403);
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object")
            return c.json({ error: "expected a JSON object" }, 400);
        const username = String(b.username ?? "").trim().toLowerCase();
        const password = String(b.password ?? "");
        if (!/^[a-z0-9._-]{2,32}$/.test(username))
            return c.json({ error: "username: 2-32 chars, a-z0-9._-" }, 400);
        if (password.length < 8)
            return c.json({ error: "password: at least 8 characters" }, 400);
        const result = db.transaction(() => {
            if (usersExist(db))
                return "closed" as const;
            if (!first.valid(b.setupCode))
                return "code" as const;
            const info = db.prepare("INSERT INTO users (username, pass_hash) VALUES (?,?)").run(username, hashPassword(password));
            db.prepare("DELETE FROM auth_sessions").run();
            issueSession(c, db, Number(info.lastInsertRowid), secure(c));
            return "ok" as const;
        })();
        if (result === "closed")
            return c.json({ error: "registration is closed — an account already exists" }, 403);
        if (result === "code")
            return c.json({ error: "Enter the current setup code from the hub terminal. If it expired, restart the hub." }, 403);
        first.close();
        return c.json({ ok: true, username });
    });
    app.post("/api/v1/auth/login", async (c) => {
        const b = await c.req.json();
        const row = db
            .prepare("SELECT id, pass_hash FROM users WHERE username = ?")
            .get(String(b.username ?? "").trim().toLowerCase()) as {
            id: number;
            pass_hash: string;
        } | undefined;
        if (!row || !verifyPassword(String(b.password ?? ""), row.pass_hash))
            return c.json({ error: "invalid credentials" }, 401);
        issueSession(c, db, row.id, secure(c));
        return c.json({ ok: true });
    });
    app.post("/api/v1/auth/logout", (c) => {
        const cookies = String(c.req.header("cookie") ?? "");
        const m = cookies.match(new RegExp(`${COOKIE}=([a-f0-9]{48,64})`));
        if (m)
            db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(sha256hex(m[1]));
        sessionsChanged(db);
        c.header("set-cookie", `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure(c) ? "; Secure" : ""}`);
        return c.json({ ok: true });
    });
    app.post("/api/v1/auth/password", async (c) => {
        const u = cookieUser(c, db) ?? basicUser(c, db);
        if (!u)
            return c.json({ error: "not authenticated" }, 401);
        const b = await c.req.json();
        const row = db.prepare("SELECT pass_hash FROM users WHERE id = ?").get(u.id) as {
            pass_hash: string;
        };
        if (!verifyPassword(String(b.current ?? ""), row.pass_hash))
            return c.json({ error: "current password is wrong" }, 401);
        if (String(b.next ?? "").length < 8)
            return c.json({ error: "new password: at least 8 characters" }, 400);
        db.transaction(() => {
            db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?").run(hashPassword(String(b.next)), u.id);
            db.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(u.id);
            issueSession(c, db, u.id, secure(c));
        }).immediate();
        sessionsChanged(db);
        return c.json({ ok: true });
    });
}
