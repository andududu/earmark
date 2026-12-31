import { basicUser } from "./auth.js";
import type { DB } from "./db.js";
import { ownerMessageWithheld } from "./owner-conversation.js";
import { ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
type Row = Record<string, any>;
export type AttachmentReader = {
    machine: string | null;
    session?: string;
    handle?: string;
};
export function ownerChatWrite(c: any, db: DB, caller: {
    ok: boolean;
    machine: string | null;
}, policy?: () => BrowserOriginPolicy, allowLegacyBasic = false, body: "json" | "bytes" = "json"): boolean {
    const header = c.req.header("authorization") ?? "";
    if (!caller.ok || caller.machine || /^Bearer(?:\s|$)/i.test(header.trim()) || c.req.header("x-earmark-resident-session"))
        return false;
    if (!(body === "bytes" ? /^application\/octet-stream(?:;|$)/i : /^application\/json(?:;|$)/i).test(c.req.header("content-type") ?? ""))
        return false;
    if (!/(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "") && header.startsWith("Basic "))
        return allowLegacyBasic || Boolean(basicUser(c, db));
    const principal = ownerBrowserSession(c, db), origin = policy && verifiedBrowserOrigin(c, policy());
    return Boolean(principal && origin && sameBrowserOrigin(c, origin) && validBrowserCsrf(c, principal, body));
}
export function ensureOwnerChatAttachmentSchema(db: DB): void {
    const columns = new Set((db.prepare("PRAGMA table_info(resident_chat_uploads)").all() as Row[]).map(r => r.name));
    if (!columns.has("agent_safe"))
        db.exec("ALTER TABLE resident_chat_uploads ADD COLUMN agent_safe INTEGER NOT NULL DEFAULT 0");
    for (const column of ["recipient_handle", "recipient_machine", "recipient_session"]) {
        if (!columns.has(column))
            db.exec(`ALTER TABLE resident_chat_uploads ADD COLUMN ${column} TEXT`);
    }
}
export function canReadOwnerChatAttachment(db: DB, row: Row, reader: AttachmentReader): boolean {
    if (reader.machine === null)
        return true;
    if (ownerMessageWithheld(db, row.message_id))
        return false;
    if (!reader.session || !row.recipient_session || row.recipient_machine !== reader.machine || row.recipient_session !== reader.session)
        return false;
    if (reader.handle && reader.handle !== row.recipient_handle)
        return false;
    const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=? AND machine=? AND session_uuid=? AND external=0")
        .get(row.recipient_handle, reader.machine, reader.session) as Row | undefined;
    return !!agent;
}
export function ownerChatAttachmentsByMessage(db: DB, ids: number[], reader: AttachmentReader): Map<number, Row[]> {
    const out = new Map<number, Row[]>();
    if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_chat_uploads'").get())
        return out;
    const rows = db.prepare(`SELECT u.* FROM resident_chat_uploads u JOIN ledger_messages m ON m.id=u.message_id
    WHERE u.message_id IN (${ids.map(() => "?").join(",")}) AND m.from_handle='human' AND m.to_addr=u.recipient_handle ORDER BY u.rowid`).all(...ids) as Row[];
    for (const row of rows) {
        if (!canReadOwnerChatAttachment(db, row, reader))
            continue;
        const list = out.get(row.message_id) ?? [];
        const own = reader.machine === null ? "" : `?from=${encodeURIComponent(row.recipient_handle)}&session=${encodeURIComponent(reader.session ?? "")}`;
        const url = `/api/v1/ledger/messages/${row.message_id}/owner-attachments/${row.id}${own}`;
        list.push({ id: row.id, name: row.file_name, type: row.mime_type, size: row.size, sha256: row.sha256,
            image: ["image/png", "image/jpeg", "image/webp"].includes(row.mime_type), url });
        out.set(row.message_id, list);
    }
    return out;
}
export function ownerChatAttachmentHints(db: DB, ids: number[], reader: AttachmentReader): Map<number, string> {
    const out = new Map<number, string>();
    if (!ids.length || reader.machine === null || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_chat_uploads'").get())
        return out;
    const rows = db.prepare(`SELECT u.* FROM resident_chat_uploads u JOIN ledger_messages m ON m.id=u.message_id
    WHERE u.message_id IN (${ids.map(() => "?").join(",")}) AND m.from_handle='human' AND m.to_addr=u.recipient_handle AND u.recipient_machine=?`).all(...ids, reader.machine) as Row[];
    const counts = new Map<number, {
        handle: string;
        n: number;
    }>();
    for (const row of rows) {
        if (canReadOwnerChatAttachment(db, row, reader) || ownerMessageWithheld(db, row.message_id))
            continue;
        const entry = counts.get(row.message_id) ?? { handle: row.recipient_handle, n: 0 };
        entry.n++;
        counts.set(row.message_id, entry);
    }
    for (const [id, { handle, n }] of counts)
        out.set(id, `Owner attached ${n} file(s) for @${handle}. As @${handle}, read this message again with GET /api/v1/ledger/messages/${id}?from=${handle}&session=<your-session-id> to list owner_attachments, then download each url exactly as listed with your machine token.`);
    return out;
}
