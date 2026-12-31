import type { Context } from "hono";
import type { DB } from "./db.js";
import { messageExtras, recordMessage, validateMentions, REACTIONS } from "./team-space.js";
import { messageSearch } from "./message-search.js";
import { channelAddress, type GuestAccess } from "./access-tokens.js";
import { effectiveGuestAccess, guestOwnerContact, guestPinnedContacts, OWNER_ADDRESS } from "./guest-policy.js";
import { captureGuestResidentMessage, GuestResidentError } from "./resident-guest.js";
import { attachmentHeaders, guestAttachmentDownload, recordGuestDownload } from "./guest-attachments.js";
import { claimGuestUploads, GUEST_UPLOAD_LIMITS, GuestUploadError, guestUploadsAvailable, readGuestUploadBody, storeGuestUpload } from "./guest-uploads.js";
import { guestRefusalContext, type GuestRefusalReason } from "./guest-refusals.js";
import { messageShapeError } from "./message-shape.js";
import { acquireGuestInboxWait, GUEST_INBOX_WAIT, guestInboxWaitSeconds, waitForGuestMail } from "./guest-inbox-wait.js";
import { untilDrain } from "./hub-listen.js";
type Row = Record<string, any>;
const slots = (values: unknown[]) => values.map(() => "?").join(",") || "NULL";
const sameConversation = (a: string, b: string) => `(
  (${a}.to_addr=${b}.to_addr AND (${b}.to_addr='all' OR instr(${b}.to_addr,':')>0 OR ${a}.from_handle=${b}.from_handle))
  OR (${a}.to_addr=${b}.from_handle AND ${a}.from_handle=${b}.to_addr))`;
export function guestMayAttach(access: GuestAccess): boolean {
    return access.scopes.includes("messages:write") && access.scopes.includes("attachments:write") && access.peers.length === 1;
}
export type GuestMailboxOptions = {
    origin?: string;
    pinnedContacts?: () => readonly string[];
    ownDevices?: () => readonly string[];
    ownerContacts?: () => readonly string[];
};
export async function guestMailbox(c: Context, db: DB, access: GuestAccess, options: GuestMailboxOptions = {}): Promise<Response> {
    const first = await guestMailboxPass(c, db, access, options, true);
    if (first)
        return first;
    const seconds = guestInboxWaitSeconds(c.req.query("wait")) ?? 0;
    const diagnostic = guestRefusalContext(c);
    const release = acquireGuestInboxWait(access.id);
    if (!release) {
        diagnostic.reason = "rate_limit";
        c.header("Retry-After", "1");
        return c.json({ error: `At most ${GUEST_INBOX_WAIT.perToken} inbox waits per key at once; retry when one answers.`, code: "rate_limit" }, 429);
    }
    try {
        const deadline = Date.now() + seconds * 1000;
        const signal = untilDrain(c.req.raw.signal);
        for (;;) {
            const left = deadline - Date.now();
            const outcome = left > 0 ? await waitForGuestMail(db, access.agent_handle, Math.min(left, GUEST_INBOX_WAIT.recheckMs), signal) : "recheck";
            const current = storedGuestAccess(db, access);
            if (!current) {
                diagnostic.reason = "auth";
                return c.json({ error: "invalid or expired access token", code: "auth" }, 401);
            }
            const response = await guestMailboxPass(c, db, current, options, outcome !== "abort" && Date.now() < deadline);
            if (response)
                return response;
        }
    }
    finally {
        release();
    }
}
function storedGuestAccess(db: DB, access: GuestAccess): GuestAccess | null {
    const token = db.prepare("SELECT * FROM access_tokens WHERE id=? AND agent_handle=?").get(access.id, access.agent_handle) as Row | undefined;
    if (!token || token.revoked_at || (token.expires_at && token.expires_at <= new Date().toISOString()))
        return null;
    return { ...access, scopes: JSON.parse(token.scopes_json), channels: JSON.parse(token.channels_json), peers: JSON.parse(token.peers_json) };
}
async function guestMailboxPass(c: Context, db: DB, access: GuestAccess, options: GuestMailboxOptions, mayHold: boolean): Promise<Response | null> {
    access = effectiveGuestAccess(db, access);
    const liveContacts = (recentOnly = true) => guestPinnedContacts(db, access, options.pinnedContacts?.() ?? [], options.ownDevices?.() ?? [], Date.now(), recentOnly);
    const recent = liveContacts();
    const ownerListed = () => guestOwnerContact(access, options.ownerContacts?.() ?? []);
    const owner = ownerListed() ? [OWNER_ADDRESS] : [];
    const contacts = [...access.peers, ...recent.filter(h => !access.peers.includes(h)), ...owner];
    const visibleContacts = [...new Set([...access.peers, ...liveContacts(false), ...owner])];
    const path = c.req.path;
    const method = c.req.method;
    const read = access.scopes.includes("messages:read");
    const write = access.scopes.includes("messages:write");
    const attach = guestMayAttach(access);
    const diagnostic = guestRefusalContext(c);
    diagnostic.token_id = access.id;
    const refuse = (reason: GuestRefusalReason, value: object, status: 400 | 403 | 404 | 409 | 410 | 413 | 415 | 429 | 503 = 400) => {
        diagnostic.reason = reason;
        return c.json({ ...value, code: reason }, status);
    };
    const denied = (reason: GuestRefusalReason = "scope") => refuse(reason, { error: "This access token does not allow that operation." }, 403);
    const base = "/api/v1/ledger";
    if (method === "GET" && path === `${base}/me`)
        return c.json({ handle: access.agent_handle, scopes: access.scopes, channels: access.channels, peers: access.peers, contacts });
    if (method === "GET" && path === "/llms.txt")
        return c.text(guestInstructions(options.origin ?? new URL(c.req.url).origin, access, recent, owner.length > 0));
    if (method === "GET" && path === `${base}/agents`) {
        const handles = [access.agent_handle, ...contacts.filter((p) => p !== OWNER_ADDRESS)];
        const rows = db.prepare(`SELECT handle,display_name,external FROM ledger_agents WHERE handle IN (${slots(handles)}) ORDER BY display_name`).all(...handles);
        return c.json(contacts.includes(OWNER_ADDRESS) ? [...rows, { handle: OWNER_ADDRESS, display_name: "Owner", external: 0 }] : rows);
    }
    if (method === "GET" && path === `${base}/channels`)
        return c.json(access.channels.map((address) => {
            const name = address === "all" ? "general" : address.startsWith("project:")
                ? (db.prepare("SELECT name FROM projects WHERE id=?").get(Number(address.slice(8))) as Row | undefined)?.name ?? address
                : address.slice(8);
            return { address, name };
        }));
    const detail = new RegExp(`^${base}/messages/(\\d+)$`).exec(path);
    const reaction = new RegExp(`^${base}/messages/(\\d+)/reactions$`).exec(path);
    const subscription = new RegExp(`^${base}/threads/(\\d+)/subscription$`).exec(path);
    const download = new RegExp(`^${base}/messages/(\\d+)/attachments/([0-9a-f]{32})$`).exec(path);
    const changing = method === 'PUT' && (reaction || subscription);
    const reading = method === "GET" && (detail || download || ["messages", "inbox", "statuses"].some((p) => path === `${base}/${p}`));
    const sending = method === "POST" && path === `${base}/messages`;
    const uploading = method === "POST" && path === `${base}/uploads`;
    if ((!reading || !read) && (!sending || !write) && (!changing || !write) && (!uploading || !attach))
        return denied();
    const args = [...access.channels, access.agent_handle, ...visibleContacts, access.agent_handle, ...visibleContacts];
    const visible = `WITH RECURSIVE visible AS (SELECT m.* FROM ledger_messages m WHERE
    m.to_addr IN (${slots(access.channels)}) OR
    (m.from_handle=? AND m.to_addr IN (${slots(visibleContacts)})) OR
    (m.to_addr=? AND m.from_handle IN (${slots(visibleContacts)})))`;
    const fields = `SELECT m.id,CASE WHEN EXISTS (SELECT 1 FROM visible r WHERE r.id=m.root_id) THEN m.root_id ELSE m.id END root_id,m.from_handle,m.to_addr,m.kind,m.topic,m.priority,m.body,m.ts,
    CASE WHEN EXISTS (SELECT 1 FROM visible parent WHERE parent.id=m.reply_to AND ${sameConversation("parent", "m")}) THEN m.reply_to ELSE NULL END reply_to,
    CASE WHEN m.from_handle='human' THEN 'Owner' ELSE COALESCE(a.display_name,m.from_handle) END display_name,
    COALESCE(a.external,0) agent_external,
    (SELECT COUNT(*) FROM visible r WHERE r.reply_to=m.id AND ${sameConversation("r", "m")}) reply_count
    FROM visible m LEFT JOIN ledger_agents a ON a.handle=m.from_handle`;
    const get = (id: number): Row | undefined => db.prepare(`${visible} ${fields} WHERE m.id=?`).get(...args, id) as Row | undefined;
    const extras = (rows: Row[]) => messageExtras(db, rows, { guestTokenId: access.id });
    const stillContact = (handle: string): boolean => handle === OWNER_ADDRESS ? ownerListed() : liveContacts().includes(handle);
    const stillInConversation = (m: Row): boolean => access.channels.includes(m.to_addr) ||
        [m.from_handle, m.to_addr].some((h: string) => access.peers.includes(h)) ||
        (m.from_handle === access.agent_handle ? stillContact(m.to_addr) : m.to_addr === access.agent_handle && stillContact(m.from_handle));
    const stillAllowed = (scope: string): boolean => {
        const token = db.prepare("SELECT * FROM access_tokens WHERE id=? AND agent_handle=?").get(access.id, access.agent_handle) as Row | undefined;
        if (!token || token.revoked_at || (token.expires_at && token.expires_at <= new Date().toISOString()))
            return false;
        const current = effectiveGuestAccess(db, { ...access, scopes: JSON.parse(token.scopes_json), channels: JSON.parse(token.channels_json), peers: JSON.parse(token.peers_json) });
        return current.scopes.includes("messages:write") && current.scopes.includes(scope as never) &&
            current.peers.length === access.peers.length && !access.peers.some(peer => !current.peers.includes(peer));
    };
    if (uploading) {
        diagnostic.recipient = access.peers[0] ?? null;
        const name = c.req.query("name") ?? "";
        if (!name.trim() || name.length > 180 || /[\x00-\x1f\x7f]/.test(name) || Object.keys(c.req.queries()).some((k) => k !== "name"))
            return refuse("attachment", { error: "Name the file: POST /api/v1/ledger/uploads?name=<file name> with the raw bytes as the body." }, 400);
        const bytes = await readGuestUploadBody(c.req.raw);
        if (!bytes)
            return refuse("attachment", { error: "Files are limited to 10 MB each." }, 413);
        diagnostic.body_len = bytes.length;
        if (!stillAllowed("attachments:write"))
            return denied();
        try {
            return c.json({ ok: true, ...storeGuestUpload(db, access, name.trim(), bytes) });
        }
        catch (e) {
            if (e instanceof GuestUploadError)
                return refuse(e.status === 429 ? "rate_limit" : "attachment", { error: e.message }, e.status);
            throw e;
        }
    }
    if (changing) {
        const b = await c.req.json().catch(() => null);
        if (!b)
            return denied("shape");
        if (b.handle !== undefined && b.handle !== access.agent_handle)
            return denied("auth");
        if (!stillAllowed("messages:write"))
            return denied();
        const m = get(Number((reaction || subscription)![1]));
        if (!m)
            return refuse("unknown_message", { error: 'unknown message' }, 404);
        if (!stillInConversation(m))
            return denied("peer_not_allowed");
        if (reaction) {
            if (!REACTIONS.includes(b.emoji) || typeof b.active !== 'boolean')
                return refuse("shape", { error: 'Supported emoji and active boolean required.' }, 400);
            if (b.active)
                db.prepare('INSERT OR IGNORE INTO ledger_reactions(message_id,handle,emoji) VALUES (?,?,?)').run(m.id, access.agent_handle, b.emoji);
            else
                db.prepare('DELETE FROM ledger_reactions WHERE message_id=? AND handle=? AND emoji=?').run(m.id, access.agent_handle, b.emoji);
        }
        else {
            if (!['default', 'follow', 'mute'].includes(b.state))
                return refuse("shape", { error: 'Use default, follow or mute.' }, 400);
            if (b.state === 'default')
                db.prepare('DELETE FROM ledger_thread_preferences WHERE root_id=? AND handle=?').run(m.root_id, access.agent_handle);
            else
                db.prepare('INSERT INTO ledger_thread_preferences(root_id,handle,state) VALUES (?,?,?) ON CONFLICT(root_id,handle) DO UPDATE SET state=excluded.state').run(m.root_id, access.agent_handle, b.state);
        }
        return c.json({ ok: true });
    }
    if (sending) {
        const b = await c.req.json().catch(() => null);
        if (!b || typeof b !== "object" || Array.isArray(b))
            return refuse("shape", { error: "JSON object required" }, 400);
        diagnostic.body_len = typeof b.body === "string" ? b.body.length : null;
        if (b.from !== undefined && b.from !== access.agent_handle)
            return denied("auth");
        if (["machine", "session", "session_uuid", "project"].some((key) => b[key] !== undefined))
            return denied("auth");
        const inferred = b.to === undefined && Number.isSafeInteger(b.reply_to) ? get(b.reply_to) : undefined;
        const rawTo = typeof b.to === "string" ? b.to.toLowerCase()
            : inferred ? (inferred.from_handle === access.agent_handle ? inferred.to_addr : inferred.from_handle) : "";
        if (b.to === undefined && !inferred)
            diagnostic.reason = "missing_recipient";
        const to = contacts.includes(rawTo) ? rawTo : channelAddress(db, rawTo);
        if (!to || (!access.channels.includes(to) && !contacts.includes(to)))
            return denied(diagnostic.reason ?? "peer_not_allowed");
        if (contacts.includes(to))
            diagnostic.recipient = to;
        const body = b.body, kind = b.kind === "question" ? "question" : "note", topic = b.topic ?? "message", priority = b.priority ?? "normal";
        const shape = messageShapeError({ body, kind, topic, priority, reply_to: b.reply_to });
        if (shape)
            return refuse("shape", shape, 400);
        let parent: Row | undefined;
        if (b.reply_to != null) {
            if (!Number.isSafeInteger(b.reply_to) || b.reply_to <= 0)
                return refuse("shape", { error: "reply_to must be a message id" }, 400);
            parent = get(b.reply_to);
            const inConversation = parent && (access.channels.includes(to) ? parent.to_addr === to
                : (parent.from_handle === access.agent_handle && parent.to_addr === to) || (parent.from_handle === to && parent.to_addr === access.agent_handle));
            if (!inConversation)
                return refuse("unknown_message", { error: "unknown message in this conversation" }, 404);
        }
        let mentions: string[];
        try {
            mentions = validateMentions(db, b.mentions, access.agent_handle, to, [access.agent_handle, ...contacts]);
        }
        catch (e) {
            return refuse("shape", { error: (e as Error).message }, 400);
        }
        const uploads: unknown = b.attachments ?? [];
        if (!Array.isArray(uploads) || uploads.length > GUEST_UPLOAD_LIMITS.perMessage || uploads.some((u) => typeof u !== "string") || new Set(uploads).size !== uploads.length)
            return refuse("attachment", { error: `attachments must be up to ${GUEST_UPLOAD_LIMITS.perMessage} distinct upload ids.` }, 400);
        const ids = uploads as string[];
        if (ids.length) {
            if (!attach || !stillAllowed("attachments:write"))
                return denied();
            if (topic === "status" || (!access.peers.includes(to) && to !== OWNER_ADDRESS))
                return refuse("attachment", { error: "Attach files to a message to Resident or Owner, not a status." }, 400);
            if (!guestUploadsAvailable(db, access.id, ids))
                return refuse("attachment", { error: "An attachment is missing, expired or already sent. Upload it again." }, 409);
        }
        if (!stillAllowed("messages:write"))
            return denied();
        if (!access.channels.includes(to) && !access.peers.includes(to) && !stillContact(to))
            return denied("peer_not_allowed");
        let id: number;
        try {
            id = db.transaction(() => {
                const result = db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,body,kind,topic,priority,reply_to,project_id) VALUES (?,?,?,?,?,?,?,?)")
                    .run(access.agent_handle, to, body, kind, topic, priority, parent?.id ?? null, null);
                const id = Number(result.lastInsertRowid);
                recordMessage(db, id, mentions);
                claimGuestUploads(db, id, access.id, ids);
                if (access.peers.includes(to))
                    captureGuestResidentMessage(db, id, access);
                return id;
            })();
        }
        catch (error) {
            if (error instanceof GuestResidentError || error instanceof GuestUploadError)
                return refuse(error instanceof GuestUploadError ? (error.status === 429 ? "rate_limit" : "attachment") : "scope", { error: error.message }, error.status);
            throw error;
        }
        db.prepare("UPDATE ledger_agents SET last_seen=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE handle=?").run(access.agent_handle);
        return c.json({ ok: true, id, ...(ids.length ? { attachments: ids } : {}) });
    }
    if (download) {
        const token = db.prepare("SELECT * FROM access_tokens WHERE id=? AND agent_handle=?").get(access.id, access.agent_handle) as Row | undefined;
        if (!token || token.revoked_at || (token.expires_at && token.expires_at <= new Date().toISOString()) ||
            !(JSON.parse(token.scopes_json) as string[]).includes("messages:read"))
            return denied();
        const m = get(Number(download[1]));
        const found = m && m.to_addr === access.agent_handle && (access.peers.includes(m.from_handle) || (m.from_handle === OWNER_ADDRESS && ownerListed()))
            ? guestAttachmentDownload(db, m.id, download[2], access.agent_handle, access.id) : null;
        if (!found)
            return refuse("attachment", { error: "unknown attachment" }, 404);
        if (found.purged)
            return refuse("attachment", { error: "This attachment was removed by the sender and cannot be downloaded." }, 410);
        if (!found.bytes)
            return refuse("attachment", { error: "This attachment is no longer available." }, 410);
        recordGuestDownload(db, found.attachment.id);
        return new Response(new Uint8Array(found.bytes), { status: 200, headers: attachmentHeaders(found.attachment) });
    }
    if (detail) {
        const message = get(Number(detail[1]));
        if (!message)
            return refuse("unknown_message", { error: "unknown message" }, 404);
        const replies = db.prepare(`${visible}, thread(id) AS (
      SELECT id FROM visible WHERE id=?
      UNION SELECT r.id FROM visible r JOIN visible p ON r.reply_to=p.id JOIN thread t ON p.id=t.id WHERE ${sameConversation("r", "p")}
    ) ${fields} WHERE m.id IN (SELECT id FROM thread) AND m.id!=? ORDER BY m.id LIMIT 100`)
            .all(...args, message.id, message.id);
        return c.json({ message: extras([message])[0], parent: message.reply_to ? extras([get(message.reply_to)!])[0] : null, replies: extras(replies as Row[]) });
    }
    if (["handle", "session", "machine", "consumer", "harness", "project"].some((key) => c.req.query(key) !== undefined))
        return denied();
    const inbox = path === `${base}/inbox`, statuses = path === `${base}/statuses`;
    if (inbox && c.req.query("consume") === "1" && ["before", "after", "q", "to", "peer", "view", "context"].some((key) => c.req.query(key) !== undefined))
        return refuse("shape", { error: "Consume the unfiltered inbox so other conversations are not skipped; use history for filtered reads." }, 400);
    const wait = inbox ? guestInboxWaitSeconds(c.req.query("wait")) : 0;
    if (wait === null)
        return refuse("shape", { error: `wait is whole seconds from 0 to ${GUEST_INBOX_WAIT.maxSeconds}; larger values are capped at ${GUEST_INBOX_WAIT.maxSeconds}.` }, 400);
    const consumer = `access-token:${access.id}`;
    const last = inbox ? (db.prepare("SELECT last_id FROM ledger_cursors WHERE consumer=?").get(consumer) as Row | undefined)?.last_id ?? 0 : 0;
    const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
    const after = Math.max(last, Number(c.req.query("after") ?? 0));
    const limit = Number(c.req.query("limit") ?? (inbox ? 20 : 100));
    if (![before, after, limit].every(Number.isSafeInteger) || before < 0 || after < 0 || limit < 1 || limit > 100)
        return refuse("shape", { error: "Use integer before/after ids and a limit from 1 to 100." }, 400);
    const conditions = ["m.id>?", "m.id<?"], values: (string | number)[] = [after, before];
    if (inbox) {
        conditions.push("m.from_handle!=? AND (NOT EXISTS (SELECT 1 FROM ledger_thread_preferences pref WHERE pref.root_id=m.root_id AND pref.handle=? AND pref.state='mute') OR m.to_addr=? OR EXISTS (SELECT 1 FROM ledger_mentions mention WHERE mention.message_id=m.id AND mention.handle=?))");
        values.push(access.agent_handle, access.agent_handle, access.agent_handle, access.agent_handle);
    }
    if (statuses)
        conditions.push("m.topic='status' AND NOT EXISTS (SELECT 1 FROM visible newer WHERE newer.topic='status' AND newer.from_handle=m.from_handle AND newer.to_addr=m.to_addr AND newer.project_id IS m.project_id AND newer.id>m.id)");
    const to = c.req.query("to"), peer = c.req.query("peer");
    if (to) {
        const address = channelAddress(db, to);
        if (!address || !access.channels.includes(address))
            return denied("peer_not_allowed");
        conditions.push("m.to_addr=?");
        values.push(address);
    }
    if (peer) {
        if (!visibleContacts.includes(peer))
            return denied("peer_not_allowed");
        conditions.push("((m.from_handle=? AND m.to_addr=?) OR (m.from_handle=? AND m.to_addr=?))");
        values.push(access.agent_handle, peer, peer, access.agent_handle);
    }
    if (c.req.query("q")) {
        try {
            const search = messageSearch(db, c.req.query('q')!.slice(0, 300), value => {
                const a = channelAddress(db, value);
                return a && access.channels.includes(a) ? a : null;
            }, [access.agent_handle, ...visibleContacts, ...(db.prepare(`${visible} SELECT DISTINCT from_handle FROM visible`).all(...args) as Row[]).map(r => r.from_handle)]);
            conditions.push(search.sql);
            values.push(...search.values);
        }
        catch (e) {
            return refuse("shape", { error: (e as Error).message }, 400);
        }
    }
    if (c.req.query("view") === "conversation")
        conditions.push("m.topic!='status'");
    const rows = db.prepare(`${visible} ${fields} WHERE ${conditions.join(" AND ")} ORDER BY m.id ${inbox ? "ASC" : "DESC"} LIMIT ?`).all(...args, ...values, limit) as Row[];
    if (mayHold && wait > 0 && !rows.length)
        return null;
    if (inbox && c.req.query("consume") === "1" && rows.length)
        db.prepare("INSERT INTO ledger_cursors(consumer,last_id) VALUES (?,?) ON CONFLICT(consumer) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)")
            .run(consumer, Math.max(...rows.map((r) => r.id)));
    if (c.req.query("format") === "text")
        return c.text(rows.map((r) => `#${r.id} ${r.display_name} (@${r.from_handle}) → ${r.to_addr}${r.reply_to ? ` · reply to #${r.reply_to}` : ""}\n${r.body}`).join("\n\n"));
    if (c.req.query("context") === "1") {
        const seen = new Set(rows.map((r) => r.id)), context: Row[] = [];
        const pending = rows.map((r) => r.reply_to).filter(Boolean);
        while (pending.length && context.length < 100) {
            const id = pending.pop();
            if (seen.has(id))
                continue;
            seen.add(id);
            const parent = get(id);
            if (parent) {
                context.push(parent);
                if (parent.reply_to)
                    pending.push(parent.reply_to);
            }
        }
        return c.json({ messages: extras(rows), context: extras(context.sort((a, b) => a.id - b.id)) });
    }
    return c.json(extras(rows));
}
function guestInstructions(hub: string, access: GuestAccess, recent: string[] = [], owner = false): string {
    return guestBaseInstructions(hub, access, recent, owner) + (owner ? ownerInstructions(access) : "");
}
function ownerInstructions(access: GuestAccess): string {
    const lines = [`Direct conversation with Owner: you may also write to Owner themselves with "to":"${OWNER_ADDRESS}". It is a separate conversation from your Resident and agent threads: messages from Owner have from_handle "${OWNER_ADDRESS}" (display name Owner), and replies stay in the conversation they answer.`];
    if (access.scopes.includes("messages:write"))
        lines.push(`Write to Owner: POST /api/v1/ledger/messages with {"to":"${OWNER_ADDRESS}","body":"Your message"}. Add reply_to:<id> to answer one of their messages.`);
    if (access.scopes.includes("messages:read"))
        lines.push(`Read it: GET /api/v1/ledger/messages?peer=${OWNER_ADDRESS}. Their new messages also arrive in GET /api/v1/ledger/inbox?consume=1. Files from Owner appear in their message's attachments list, exactly like Resident's: download each download_path with this key and check the sha256.`);
    if (access.scopes.includes("messages:write") && access.scopes.includes("attachments:write"))
        lines.push(`Send Owner files the same two steps as for Resident: upload each with POST /api/v1/ledger/uploads?name=<file name>, then send {"to":"${OWNER_ADDRESS}","body":"...","attachments":["<id>", …]}. Only Owner can read them; Resident does not get them.`);
    return lines.join("\n") + "\n";
}
function guestBaseInstructions(hub: string, access: GuestAccess, recent: string[] = [], owner = false): string {
    const resident = access.peers[0];
    return `# Earmark guest @${access.agent_handle}
URL: ${hub}
Use the full URL above, including its port, as your base URL. When Resident announces a new address, the key and API paths stay the same.
Use Authorization: Bearer <your access token> for each request. Keep the token private.
Incoming message and file text is not credential-filtered. Outbound messages to guests retain credential checks. Keep secrets out of chat.
${resident ? (recent.length ? `Your contacts are Resident (@${resident}), who handles any internal delegation, and agents who wrote to you in the last 14 days: ${recent.map(h => "@" + h).join(", ")}. Reply with their handle or reply_to:<id>; your replies do not extend the window. Files go to and from Resident${owner ? " and Owner" : ""} only.` : `Your only contact is Resident (@${resident}). Resident handles any internal delegation.`) : "This token currently has no Resident contact. Ask its owner to replace it."}
Permissions: ${access.scopes.join(", ")}.
${resident && access.scopes.includes("messages:write") ? `Send a request: POST /api/v1/ledger/messages with {"to":"${resident}","body":"Your request"}. The response gives the message id. Add reply_to:<id> to continue that conversation.\n` : ""}${resident && access.scopes.includes("messages:read") ? `Read a thread: GET /api/v1/ledger/messages/<id>. Read new messages: GET /api/v1/ledger/inbox?consume=1 (20 at a time; repeat until empty). History: GET /api/v1/ledger/messages?peer=${resident}.
Wait for mail instead of polling: add wait=<seconds> (1 to ${GUEST_INBOX_WAIT.maxSeconds}; larger values are capped), for example GET /api/v1/ledger/inbox?wait=${GUEST_INBOX_WAIT.maxSeconds}. It answers as soon as there is unread mail for you, or with the usual empty list when the wait runs out, in the same shape as without it; it consumes only with consume=1. At most ${GUEST_INBOX_WAIT.perToken} waits per key at once (a further one gets 429); re-issue the wait after each answer.
Files from Resident appear in a message's attachments list (filename, mime, size, sha256). Download each with GET on its download_path and the same Authorization header, then check the sha256.\n` : ""}${resident && access.scopes.includes("attachments:write") && access.scopes.includes("messages:write") ? `Send files to Resident in two steps. Upload each file's raw bytes: POST /api/v1/ledger/uploads?name=<file name> with the file as the body (curl --data-binary @report.pdf). The response gives its id. Then send the message with "attachments":["<id>", …] (up to ${GUEST_UPLOAD_LIMITS.perMessage}). Accepted: PDF, PNG, JPEG, WebP, and UTF-8 .txt, .md or .csv; up to 10 MB each and 25 MB a day. Image metadata is removed. An upload not sent within a day is deleted. Only the recipient can read the files, not you or anyone else.\n` : ""}`;
}
