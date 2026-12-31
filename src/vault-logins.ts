import { createHmac, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import type { DB } from "./db.js";
import { sha256 } from "./server.js";
import { VaultCryptoError, VAULT_MAX_SECRET_BYTES } from "./vault-crypto.js";
import { VaultKeyError } from "./vault-key-provider.js";
import { VaultStateError, VaultStorageError, type EncryptedFieldStore, type SealedWrite, type VaultRef } from "./vault.js";
export const LOGIN_SCOPE = "login";
export const MAX_ORIGINS = 10, MAX_TAGS = 20, MAX_CUSTOM = 20, MAX_PREVIOUS = 5;
const MAX_VALUE = 1024, MAX_TITLE = 200, MAX_LABEL = 100;
const ID = /^l[a-z2-7]{16}$/;
const VIA = ["dashboard", "get", "exec", "fill", "totp", "api", "import"] as const;
export type Via = typeof VIA[number];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS vault_login_items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  origins_json TEXT NOT NULL DEFAULT '[]',
  folder TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  username TEXT,
  fields_json TEXT NOT NULL,       -- which sealed fields exist, custom labels; never a value
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);


CREATE TABLE IF NOT EXISTS vault_access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','agent')),
  actor_handle TEXT,
  machine TEXT,
  session_uuid TEXT,
  item_id TEXT,
  item_title TEXT,
  field TEXT,
  action TEXT NOT NULL,
  via TEXT,
  outcome TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_vault_access_item ON vault_access_log(item_id, id);
CREATE INDEX IF NOT EXISTS idx_vault_access_actor ON vault_access_log(actor_handle, id);
`;
export function ensureLoginSchema(db: DB): void { db.exec(SCHEMA); }
export class LoginError extends Error {
    constructor(message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503) {
        super(message);
        this.name = "LoginError";
    }
}
export interface CustomField {
    n: number;
    label: string;
    hidden: boolean;
}
export interface FieldSet {
    password: boolean;
    totp: boolean;
    notes: boolean;
    custom: CustomField[];
    previous: number;
}
export interface LoginItem {
    id: string;
    title: string;
    origins: string[];
    folder: string | null;
    tags: string[];
    username: string | null;
    fields: FieldSet;
    created_by: string;
    updated_by: string;
    revision: number;
    created_at: string;
    updated_at: string;
}
interface ItemRow {
    id: string;
    title: string;
    origins_json: string;
    folder: string | null;
    tags_json: string;
    username: string | null;
    fields_json: string;
    created_by: string;
    updated_by: string;
    revision: number;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
}
const EMPTY: FieldSet = { password: false, totp: false, notes: false, custom: [], previous: 0 };
const publicItem = (r: ItemRow): LoginItem => ({
    id: r.id, title: r.title, origins: JSON.parse(r.origins_json), folder: r.folder, tags: JSON.parse(r.tags_json),
    username: r.username, fields: { ...EMPTY, ...JSON.parse(r.fields_json) }, created_by: r.created_by, updated_by: r.updated_by,
    revision: r.revision, created_at: r.created_at, updated_at: r.updated_at,
});
export function readableField(fields: FieldSet, field: unknown): field is string {
    if (typeof field !== "string")
        return false;
    return field === "username" || sealedPresent(fields, field);
}
const sealedPresent = (fields: FieldSet, field: string): boolean => field === "password" ? fields.password : field === "totp" ? fields.totp : field === "notes" ? fields.notes
    : /^field-([1-9]|1[0-9]|20)$/.test(field) ? fields.custom.some(f => `field-${f.n}` === field)
        : /^password-prev-[1-5]$/.test(field) ? Number(field.slice(14)) <= fields.previous : false;
function text(value: unknown, name: string, max: number, { empty = false } = {}): string {
    if (typeof value !== "string")
        throw new LoginError(`${name} must be a string.`, 400);
    if (!empty && !value.length)
        throw new LoginError(`${name} must not be empty.`, 400);
    if (value.length > max)
        throw new LoginError(`${name} is too long (at most ${max} characters).`, 400);
    if (!(value as any).isWellFormed())
        throw new LoginError(`${name} contains a broken character.`, 400);
    return value;
}
function optionalText(value: unknown, name: string, max: number): string | null {
    return value === null || value === undefined || value === "" ? null : text(value, name, max);
}
export function normalizeOrigin(value: unknown): string {
    const raw = text(value, "A site", 2048).trim();
    let url: URL;
    try {
        url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    }
    catch {
        throw new LoginError("A site must be a web address such as https://example.com.", 400);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new LoginError("A site must be an http or https address.", 400);
    return url.origin;
}
function origins(value: unknown): string[] {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value) || value.length > MAX_ORIGINS)
        throw new LoginError(`origins must be a list of at most ${MAX_ORIGINS} sites.`, 400);
    return [...new Set(value.map(normalizeOrigin))];
}
function tags(value: unknown): string[] {
    if (value === undefined || value === null)
        return [];
    if (!Array.isArray(value) || value.length > MAX_TAGS)
        throw new LoginError(`tags must be a list of at most ${MAX_TAGS}.`, 400);
    return [...new Set(value.map(t => text(t, "A tag", 40)))];
}
function notes(value: unknown): string {
    const v = text(value, "notes", VAULT_MAX_SECRET_BYTES);
    if (Buffer.byteLength(v, "utf8") > VAULT_MAX_SECRET_BYTES)
        throw new LoginError(`notes are too long (at most ${VAULT_MAX_SECRET_BYTES} bytes).`, 400);
    return v;
}
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function base32Decode(input: string): Buffer {
    const clean = input.replace(/[\s-]/g, "").replace(/=+$/, "").toLowerCase();
    if (!clean.length || /[^a-z2-7]/.test(clean))
        throw new LoginError("A TOTP secret must be base32.", 400);
    let bits = 0, acc = 0;
    const out: number[] = [];
    for (const ch of clean) {
        acc = (acc << 5) | B32.indexOf(ch);
        bits += 5;
        if (bits >= 8) {
            out.push((acc >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}
function base32Encode(bytes: Buffer): string {
    let bits = 0, acc = 0, out = "";
    for (const b of bytes) {
        acc = (acc << 8) | b;
        bits += 8;
        while (bits >= 5) {
            out += B32[(acc >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    return bits ? out + B32[(acc << (5 - bits)) & 31] : out;
}
export interface TotpParams {
    secret: Buffer;
    algorithm: "sha1" | "sha256" | "sha512";
    digits: 6 | 8;
    period: 30 | 60;
}
export function normalizeTotp(value: unknown): string {
    const raw = text(value, "The TOTP secret", MAX_VALUE).trim();
    if (!/^otpauth:/i.test(raw)) {
        base32Decode(raw);
        return `otpauth://totp/Earmark?secret=${raw.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase()}`;
    }
    parseTotp(raw);
    return raw;
}
export function parseTotp(uri: string): TotpParams {
    let url: URL;
    try {
        url = new URL(uri);
    }
    catch {
        throw new LoginError("The TOTP URI is not valid.", 400);
    }
    if (url.protocol !== "otpauth:" || url.host.toLowerCase() !== "totp")
        throw new LoginError("Only time-based codes (otpauth://totp/…) can generate codes.", 400);
    const secret = base32Decode(url.searchParams.get("secret") ?? "");
    const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    const digits = Number(url.searchParams.get("digits") ?? 6), period = Number(url.searchParams.get("period") ?? 30);
    if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512")
        throw new LoginError("Unsupported TOTP algorithm.", 400);
    if (digits !== 6 && digits !== 8)
        throw new LoginError("TOTP codes must have 6 or 8 digits.", 400);
    if (period !== 30 && period !== 60)
        throw new LoginError("The TOTP period must be 30 or 60 seconds.", 400);
    return { secret, algorithm, digits, period };
}
export function totpCode(uri: string, nowMs: number): {
    code: string;
    expires_in: number;
} {
    const p = parseTotp(uri);
    try {
        const step = Math.floor(nowMs / 1000 / p.period);
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step));
        const mac = createHmac(p.algorithm, p.secret).update(counter).digest();
        const offset = mac[mac.length - 1] & 0x0f;
        const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** p.digits;
        return { code: String(bin).padStart(p.digits, "0"), expires_in: p.period - (Math.floor(nowMs / 1000) % p.period) };
    }
    finally {
        p.secret.fill(0);
    }
}
export interface Actor {
    kind: "owner" | "agent";
    handle: string | null;
    machine: string | null;
    session: string | null;
}
const OWNER: Actor = { kind: "owner", handle: null, machine: null, session: null };
const actorName = (a: Actor) => a.kind === "owner" ? "owner" : a.handle ?? "agent";
export interface ItemInput {
    title?: unknown;
    origins?: unknown;
    folder?: unknown;
    tags?: unknown;
    username?: unknown;
    password?: unknown;
    totp?: unknown;
    notes?: unknown;
    fields?: unknown;
}
export interface LoginVault {
    keyState(): string;
    seal(purpose: string, recordId: string, value: string): Promise<SealedWrite>;
    commit(sealed: SealedWrite, guard: () => boolean): void;
    remove(recordId: string, purpose: string, guard: () => boolean): void;
    open(recordId: string, purpose: string): Promise<string>;
}
export function loginVault(store: EncryptedFieldStore): LoginVault {
    const reader = store.readerFor("login");
    const at = (recordId: string, purpose: string): VaultRef => ({ scope: LOGIN_SCOPE, recordId, purpose });
    return {
        keyState: () => store.keyStatus().state,
        seal: (purpose, recordId, value) => store.seal(at(recordId, purpose), value),
        commit: (sealed, guard) => { store.commit(sealed, { guard }); },
        remove: (recordId, purpose, guard) => { store.remove(at(recordId, purpose), { guard }); },
        open: (recordId, purpose) => reader.open({ recordId, purpose }),
    };
}
export function newItemId(): string {
    return "l" + base32Encode(randomBytes(10)).slice(0, 16);
}
export class Logins {
    constructor(private readonly db: DB, private readonly vault: LoginVault, private readonly now: () => number = Date.now) {
        ensureLoginSchema(db);
    }
    private stamp(): string { return new Date(this.now()).toISOString(); }
    private row(id: string): ItemRow | undefined {
        if (!ID.test(id))
            return undefined;
        return this.db.prepare("SELECT * FROM vault_login_items WHERE id=? AND deleted_at IS NULL").get(id) as ItemRow | undefined;
    }
    get(id: string): LoginItem | null { const r = this.row(id); return r ? publicItem(r) : null; }
    list(query?: string | null): LoginItem[] {
        const rows = this.db.prepare("SELECT * FROM vault_login_items WHERE deleted_at IS NULL ORDER BY title COLLATE NOCASE, id").all() as ItemRow[];
        const q = query?.trim().toLowerCase();
        return rows.map(publicItem).filter(i => !q || [i.title, i.folder ?? "", i.username ?? "", ...i.origins, ...i.tags]
            .some(s => s.toLowerCase().includes(q)));
    }
    log(actor: Actor, entry: {
        item?: LoginItem | null;
        field?: string | null;
        action: string;
        via?: string | null;
        outcome: string;
        detail?: string | null;
    }): number {
        return Number(this.db.prepare(`INSERT INTO vault_access_log(at,actor_kind,actor_handle,machine,session_uuid,item_id,item_title,field,action,via,outcome,detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.stamp(), actor.kind, actor.handle, actor.machine, actor.session, entry.item?.id ?? null, entry.item?.title ?? null, entry.field ?? null, entry.action, entry.via ?? null, entry.outcome, entry.detail ?? null).lastInsertRowid);
    }
    private correct(id: number, outcome: string): void {
        this.db.prepare("UPDATE vault_access_log SET outcome=? WHERE id=?").run(outcome, id);
    }
    history(filter: {
        item?: string;
        actor?: string;
        before?: number;
        limit?: number;
    } = {}) {
        const where: string[] = [], args: unknown[] = [];
        if (filter.item) {
            where.push("item_id=?");
            args.push(filter.item);
        }
        if (filter.actor) {
            where.push(filter.actor === "owner" ? "actor_kind='owner'" : "actor_handle=?");
            if (filter.actor !== "owner")
                args.push(filter.actor);
        }
        if (filter.before) {
            where.push("id<?");
            args.push(filter.before);
        }
        const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
        return this.db.prepare(`SELECT id,at,actor_kind,actor_handle,machine,session_uuid,item_id,item_title,field,action,via,outcome,detail
      FROM vault_access_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ${limit}`).all(...args);
    }
    async read(actor: Actor, id: string, field: unknown, via: Via, guard: () => boolean): Promise<{
        item: LoginItem;
        field: string;
        value: string;
    }> {
        const item = this.get(id);
        if (!item)
            throw new LoginError("No such login.", 404);
        if (!readableField(item.fields, field))
            throw new LoginError("That login has no such field.", 404);
        const entry = this.db.transaction(() => {
            if (guard() !== true)
                throw new LoginError("Your session ended, so nothing was read.", 401);
            return this.log(actor, { item, field, action: "read", via, outcome: "ok" });
        })();
        if (field === "username")
            return { item, field, value: item.username ?? "" };
        let value: string;
        try {
            value = await this.vault.open(item.id, field);
        }
        catch (e) {
            this.correct(entry, failure(e));
            throw mapped(e);
        }
        if (guard() !== true) {
            this.correct(entry, "session-ended");
            throw new LoginError("Your session ended while the value was being read, so nothing was revealed.", 401);
        }
        return { item, field, value };
    }
    async totp(actor: Actor, id: string, via: Via, guard: () => boolean): Promise<{
        item: LoginItem;
        code: string;
        expires_in: number;
    }> {
        const item = this.get(id);
        if (!item)
            throw new LoginError("No such login.", 404);
        if (!item.fields.totp)
            throw new LoginError("That login has no TOTP secret.", 404);
        const entry = this.db.transaction(() => {
            if (guard() !== true)
                throw new LoginError("Your session ended, so nothing was read.", 401);
            return this.log(actor, { item, field: "totp", action: "totp", via, outcome: "ok" });
        })();
        let uri: string;
        try {
            uri = await this.vault.open(item.id, "totp");
        }
        catch (e) {
            this.correct(entry, failure(e));
            throw mapped(e);
        }
        if (guard() !== true) {
            this.correct(entry, "session-ended");
            throw new LoginError("Your session ended, so no code was shown.", 401);
        }
        return { item, ...totpCode(uri, this.now()) };
    }
    async create(actor: Actor, input: ItemInput, via: Via, guard: () => boolean): Promise<LoginItem> {
        if (input.title === undefined)
            throw new LoginError("A login needs a title.", 400);
        return this.write(actor, null, input, via, guard, undefined);
    }
    async update(actor: Actor, id: string, input: ItemInput, expectRevision: unknown, via: Via, guard: () => boolean): Promise<LoginItem> {
        if (!Number.isSafeInteger(expectRevision))
            throw new LoginError("expect_revision is required: send the revision you last read.", 400);
        if (!this.row(id))
            throw new LoginError("No such login.", 404);
        return this.write(actor, id, input, via, guard, expectRevision as number);
    }
    private async write(actor: Actor, id: string | null, input: ItemInput, via: Via, guard: () => boolean, expect: number | undefined): Promise<LoginItem> {
        if (!input || typeof input !== "object" || Array.isArray(input))
            throw new LoginError("Send a JSON object.", 400);
        const known = new Set(["title", "origins", "folder", "tags", "username", "password", "totp", "notes", "fields"]);
        for (const k of Object.keys(input))
            if (!known.has(k))
                throw new LoginError(`Unknown field "${k}".`, 400);
        const before = id ? this.row(id)! : null;
        const current = before ? publicItem(before) : null;
        const meta = {
            title: input.title === undefined ? current!.title : text(input.title, "title", MAX_TITLE),
            origins: input.origins === undefined ? current?.origins ?? [] : origins(input.origins),
            folder: input.folder === undefined ? current?.folder ?? null : optionalText(input.folder, "folder", MAX_LABEL),
            tags: input.tags === undefined ? current?.tags ?? [] : tags(input.tags),
            username: input.username === undefined ? current?.username ?? null : optionalText(input.username, "username", MAX_VALUE),
        };
        const password = input.password === undefined ? undefined : input.password === null || input.password === "" ? null : text(input.password, "password", MAX_VALUE);
        const totp = input.totp === undefined ? undefined : input.totp === null || input.totp === "" ? null : normalizeTotp(input.totp);
        const note = input.notes === undefined ? undefined : input.notes === null || input.notes === "" ? null : notes(input.notes);
        let custom: {
            label: string;
            value: string;
            hidden: boolean;
        }[] | undefined;
        if (input.fields !== undefined) {
            if (!Array.isArray(input.fields) || input.fields.length > MAX_CUSTOM)
                throw new LoginError(`fields must be a list of at most ${MAX_CUSTOM}.`, 400);
            custom = input.fields.map((f: any) => {
                if (!f || typeof f !== "object")
                    throw new LoginError("Each custom field needs a label and a value.", 400);
                return { label: text(f.label, "A field label", MAX_LABEL), value: text(f.value, "A field value", MAX_VALUE, { empty: true }), hidden: f.hidden !== false };
            });
        }
        const itemId = id ?? newItemId();
        const fields: FieldSet = current ? { ...current.fields, custom: [...current.fields.custom] } : { ...EMPTY, custom: [] };
        const sealed: SealedWrite[] = [];
        const removals: string[] = [];
        if (password !== undefined) {
            let old: string | null = null;
            if (fields.password)
                old = await this.vault.open(itemId, "password").catch(e => { throw mapped(e); });
            if (old !== null && old === password) { }
            else {
                if (old !== null) {
                    const previous = [old];
                    for (let n = 1; n <= Math.min(fields.previous, MAX_PREVIOUS - 1); n++)
                        previous.push(await this.vault.open(itemId, `password-prev-${n}`).catch(e => { throw mapped(e); }));
                    for (let n = 0; n < previous.length; n++)
                        sealed.push(await this.sealOrFail(`password-prev-${n + 1}`, itemId, previous[n]));
                    fields.previous = previous.length;
                }
                if (password === null) {
                    if (fields.password)
                        removals.push("password");
                    fields.password = false;
                }
                else {
                    sealed.push(await this.sealOrFail("password", itemId, password));
                    fields.password = true;
                }
            }
        }
        if (totp !== undefined) {
            if (totp === null) {
                if (fields.totp)
                    removals.push("totp");
                fields.totp = false;
            }
            else {
                sealed.push(await this.sealOrFail("totp", itemId, totp));
                fields.totp = true;
            }
        }
        if (note !== undefined) {
            if (note === null) {
                if (fields.notes)
                    removals.push("notes");
                fields.notes = false;
            }
            else {
                sealed.push(await this.sealOrFail("notes", itemId, note));
                fields.notes = true;
            }
        }
        if (custom !== undefined) {
            for (const f of fields.custom)
                if (f.n > custom.length)
                    removals.push(`field-${f.n}`);
            fields.custom = [];
            for (let i = 0; i < custom.length; i++) {
                sealed.push(await this.sealOrFail(`field-${i + 1}`, itemId, custom[i].value));
                fields.custom.push({ n: i + 1, label: custom[i].label, hidden: custom[i].hidden });
            }
        }
        const at = this.stamp(), who = actorName(actor);
        const changed = [...sealed.map(s => s.ref.purpose).filter(p => !p.startsWith("password-prev-")), ...removals];
        return this.guarded(() => this.db.transaction((): LoginItem => {
            if (guard() !== true)
                throw new LoginError("Your session ended before anything was saved.", 401);
            const live = this.db.prepare("SELECT revision, deleted_at FROM vault_login_items WHERE id=?").get(itemId) as {
                revision: number;
                deleted_at: string | null;
            } | undefined;
            if (id === null && live)
                throw new LoginError("That login id is taken; try again.", 409);
            if (id !== null && (!live || live.deleted_at || live.revision !== expect))
                throw new LoginError("This login changed since you read it; nothing was saved.", 409);
            for (const s of sealed)
                this.vault.commit(s, guard);
            for (const p of removals)
                this.vault.remove(itemId, p, guard);
            const revision = (live?.revision ?? 0) + 1;
            this.db.prepare(`INSERT INTO vault_login_items(id,title,origins_json,folder,tags_json,username,fields_json,created_by,updated_by,revision,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, origins_json=excluded.origins_json,
        folder=excluded.folder, tags_json=excluded.tags_json, username=excluded.username, fields_json=excluded.fields_json,
        updated_by=excluded.updated_by, revision=excluded.revision, updated_at=excluded.updated_at`)
                .run(itemId, meta.title, JSON.stringify(meta.origins), meta.folder, JSON.stringify(meta.tags), meta.username, JSON.stringify(fields), current?.created_by ?? who, who, revision, current?.created_at ?? at, at);
            const item = publicItem(this.row(itemId)!);
            this.log(actor, { item, field: changed.length ? changed.join(",") : null, action: id ? "update" : "create", via, outcome: "ok" });
            return item;
        })());
    }
    remove(id: string, expectRevision: unknown, guard: () => boolean): void {
        if (!Number.isSafeInteger(expectRevision))
            throw new LoginError("expect_revision is required: send the revision you last read.", 400);
        const current = this.get(id);
        if (!current)
            throw new LoginError("No such login.", 404);
        const purposes = ["password", "totp", "notes", ...current.fields.custom.map(f => `field-${f.n}`),
            ...Array.from({ length: current.fields.previous }, (_, i) => `password-prev-${i + 1}`)];
        this.guarded(() => this.db.transaction(() => {
            if (guard() !== true)
                throw new LoginError("Your session ended before anything was deleted.", 401);
            const live = this.row(id);
            if (!live || live.revision !== expectRevision)
                throw new LoginError("This login changed since you read it; nothing was deleted.", 409);
            for (const p of purposes)
                this.vault.remove(id, p, guard);
            const at = this.stamp();
            this.db.prepare("UPDATE vault_login_items SET deleted_at=?, updated_at=?, updated_by='owner', revision=revision+1, fields_json=?, username=NULL WHERE id=?")
                .run(at, at, JSON.stringify(EMPTY), id);
            this.log(OWNER, { item: current, action: "delete", via: "dashboard", outcome: "ok" });
        })());
    }
    private async sealOrFail(purpose: string, recordId: string, value: string): Promise<SealedWrite> {
        try {
            return await this.vault.seal(purpose, recordId, value);
        }
        catch (e) {
            throw mapped(e);
        }
    }
    private guarded<T>(write: () => T): T {
        try {
            return write();
        }
        catch (e) {
            throw mapped(e);
        }
    }
}
function failure(e: unknown): string {
    if (e instanceof VaultKeyError)
        return `key-${e.state}`;
    if (e instanceof VaultStateError)
        return e.kind;
    return "failed";
}
function mapped(e: unknown): Error {
    if (e instanceof LoginError)
        return e;
    if (e instanceof VaultKeyError)
        return new LoginError(`The vault key is ${e.state}; nothing was changed.`, 503);
    if (e instanceof VaultStateError) {
        if (e.kind === "conflict")
            return new LoginError("This login changed since you read it; nothing was saved.", 409);
        if (e.kind === "revoked")
            return new LoginError(e.message, 401);
        if (e.kind === "absent")
            return new LoginError("That value is missing from the vault.", 404);
        return new LoginError("The key on this host is not the key the vault was set up with.", 503);
    }
    if (e instanceof VaultCryptoError)
        return new LoginError(e.kind === "authentication" ? "The stored value could not be decrypted." : e.message, e.kind === "authentication" ? 503 : 400);
    if (e instanceof VaultStorageError)
        return new LoginError(e.message, 503);
    return new LoginError("The vault could not complete that request; nothing was changed.", 503);
}
const noStore = (c: any): void => { c.header("Cache-Control", "private, no-store"); c.header("X-Frame-Options", "DENY"); };
const viaOf = (value: unknown, fallback: Via): Via => VIA.includes(value as Via) ? value as Via : fallback;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function owner(c: any, db: DB, policy: () => BrowserOriginPolicy): string {
    if (c.req.header("authorization"))
        throw new LoginError("Sign in to the dashboard; a token cannot use the owner vault routes.", 401);
    const principal = ownerBrowserSession(c, db);
    if (typeof principal !== "string" || !principal || !cookieUser(c, db))
        throw new LoginError("Sign in to the owner dashboard to use the vault.", 403);
    const origin = verifiedBrowserOrigin(c, policy());
    if (!origin || typeof origin.origin !== "string" || sameBrowserOrigin(c, origin) !== true)
        throw new LoginError("The vault needs the same-origin dashboard.", 403);
    if (c.req.method !== "GET" && validBrowserCsrf(c, principal) !== true)
        throw new LoginError("Vault CSRF verification failed.", 403);
    return principal;
}
const ownerGuard = (c: any, db: DB, principal: string) => () => !c.req.header("authorization") && ownerBrowserSession(c, db) === principal && !!cookieUser(c, db);
export class OwnerSecretSave {
    constructor(private readonly logins: Logins, private readonly db: DB, private readonly policy: () => BrowserOriginPolicy) { }
    check(c: any): string { return owner(c, this.db, this.policy); }
    async save(c: any, principal: string, input: {
        title: string;
        value: string;
        tags?: string[];
    }): Promise<{
        item: LoginItem;
        undo: () => void;
    }> {
        if (typeof input.value !== "string" || !input.value.length)
            throw new LoginError("Paste the secret to save.", 400);
        const long = input.value.length > MAX_VALUE;
        if (long && Buffer.byteLength(input.value, "utf8") > VAULT_MAX_SECRET_BYTES)
            throw new LoginError(`The secret is too long (at most ${VAULT_MAX_SECRET_BYTES} bytes).`, 400);
        const guard = ownerGuard(c, this.db, principal);
        const item = await this.logins.create(OWNER, { title: input.title, tags: input.tags ?? [], ...(long ? { notes: input.value } : { password: input.value }) }, "dashboard", guard);
        return { item, undo: () => this.logins.remove(item.id, item.revision, guard) };
    }
}
export function vaultAgentMachines(raw: {
    agentMachines?: unknown;
} | undefined): string[] {
    const list = Array.isArray(raw?.agentMachines) ? raw!.agentMachines : [];
    return [...new Set(list.filter((m): m is string => typeof m === "string" && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(m)))];
}
export function agentActor(c: any, db: DB, session: unknown, allowed: () => string[]): Actor {
    const auth: string = c.req.header("authorization") ?? "";
    const bearer = /^Bearer\s+(.+)$/i.exec(auth);
    if (!bearer)
        throw new LoginError("Use this machine's Earmark token.", 401);
    const machine = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(sha256(bearer[1])) as {
        name: string;
    } | undefined;
    if (!machine)
        throw new LoginError("Use this machine's Earmark token.", 401);
    const actor: Actor = { kind: "agent", handle: null, machine: machine.name, session: typeof session === "string" && UUID.test(session) ? session.toLowerCase() : null };
    if (!allowed().includes(machine.name))
        throw Object.assign(new LoginError("Agents on this machine can't use Owner's vault.", 403), { actor, outcome: "machine-not-allowed" });
    if (!actor.session)
        throw new LoginError("Send your session UUID as session.", 400);
    const agent = registeredAgent(db, actor.session, machine.name);
    if (!agent) {
        throw Object.assign(new LoginError("This session is not a registered internal agent on this machine, so the vault refused.", 403), { actor, outcome: "unregistered-session" });
    }
    return { ...actor, handle: agent };
}
function registeredAgent(db: DB, session: string, machine: string): string | null {
    const row = db.prepare(`SELECT handle FROM ledger_agents WHERE lower(session_uuid)=? AND machine=? AND COALESCE(external,0)=0
    AND handle NOT IN (SELECT agent_handle FROM access_tokens WHERE agent_handle IS NOT NULL)`).get(session, machine) as {
        handle: string;
    } | undefined;
    return row?.handle ?? null;
}
const agentGuard = (c: any, db: DB, actor: Actor, allowed: () => string[]) => () => {
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    const machine = bearer && db.prepare("SELECT name FROM machines WHERE token_hash=?").get(sha256(bearer[1])) as {
        name: string;
    } | undefined;
    return !!machine && machine.name === actor.machine && allowed().includes(machine.name)
        && registeredAgent(db, actor.session!, actor.machine!) === actor.handle;
};
export function mountVaultLogins(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    vault: LoginVault;
    agentMachines: () => string[];
    now?: () => number;
}): Logins {
    const logins = new Logins(db, options.vault, options.now);
    const policy = options.originPolicy;
    const allowed = options.agentMachines;
    const limit = bodyLimit({ maxSize: 64 * 1024, onError: c => { noStore(c); return c.json({ error: "Vault request is too large." }, 413); } });
    const body = async (c: any): Promise<any> => {
        const parsed = await c.req.json().catch(() => undefined);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            throw new LoginError("Send a JSON object.", 400);
        return parsed;
    };
    const fail = (c: any, e: unknown) => {
        const err = mapped(e) as LoginError;
        const refused = (e as any)?.actor as Actor | undefined;
        if (refused)
            logins.log(refused, { action: "refused", outcome: (e as any).outcome ?? "refused", via: "api" });
        return c.json({ error: err.message }, err.status);
    };
    const KEY = (): {
        state: string;
    } => ({ state: options.vault.keyState() });
    const O = "/api/v1/vault/logins";
    app.get(O, c => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            return c.json({ items: logins.list(c.req.query("q")), key: KEY(), csrf_token: browserCsrf(principal) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get("/api/v1/vault/access", c => {
        try {
            noStore(c);
            owner(c, db, policy);
            const n = (v: string | undefined) => v && /^\d+$/.test(v) ? Number(v) : undefined;
            return c.json({ entries: logins.history({ item: c.req.query("item"), actor: c.req.query("actor"), before: n(c.req.query("before")), limit: n(c.req.query("limit")) }) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${O}/:id`, c => {
        try {
            noStore(c);
            owner(c, db, policy);
            const item = logins.get(c.req.param("id"));
            if (!item)
                throw new LoginError("No such login.", 404);
            return c.json({ item });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(O, limit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            const b = await body(c);
            owner(c, db, policy);
            const item = await logins.create(OWNER, b, "dashboard", ownerGuard(c, db, principal));
            return c.json({ item }, 201);
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put(`${O}/:id`, limit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            const { expect_revision, ...b } = await body(c);
            owner(c, db, policy);
            return c.json({ item: await logins.update(OWNER, c.req.param("id"), b, expect_revision, "dashboard", ownerGuard(c, db, principal)) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.delete(`${O}/:id`, limit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            const b = await body(c);
            owner(c, db, policy);
            logins.remove(c.req.param("id"), b.expect_revision, ownerGuard(c, db, principal));
            return c.json({ deleted: true });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${O}/:id/reveal`, limit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            const b = await body(c);
            owner(c, db, policy);
            const r = await logins.read(OWNER, c.req.param("id"), b.field, "dashboard", ownerGuard(c, db, principal));
            return c.json({ field: r.field, value: r.value, revealed_at: new Date().toISOString() });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${O}/:id/totp`, limit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            await body(c);
            owner(c, db, policy);
            const r = await logins.totp(OWNER, c.req.param("id"), "dashboard", ownerGuard(c, db, principal));
            return c.json({ code: r.code, expires_in: r.expires_in });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    const A = "/api/v1/vault/items";
    app.get(A, c => {
        try {
            noStore(c);
            const actor = agentActor(c, db, c.req.query("session"), allowed);
            const items = logins.list(c.req.query("q"));
            logins.log(actor, { action: "list", via: viaOf(c.req.query("via"), "api"), outcome: "ok", detail: `${items.length} items` });
            return c.json({ items });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${A}/:id`, c => {
        try {
            noStore(c);
            agentActor(c, db, c.req.query("session"), allowed);
            const item = logins.get(c.req.param("id"));
            if (!item)
                throw new LoginError("No such login.", 404);
            return c.json({ item });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${A}/:id/read`, limit, async (c) => {
        try {
            noStore(c);
            const b = await body(c);
            const actor = agentActor(c, db, b.session, allowed);
            const r = await logins.read(actor, c.req.param("id"), b.field, viaOf(b.via, "api"), agentGuard(c, db, actor, allowed));
            return c.json({ item: r.item.id, field: r.field, value: r.value });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${A}/:id/totp`, limit, async (c) => {
        try {
            noStore(c);
            const b = await body(c);
            const actor = agentActor(c, db, b.session, allowed);
            const r = await logins.totp(actor, c.req.param("id"), viaOf(b.via, "totp"), agentGuard(c, db, actor, allowed));
            return c.json({ item: r.item.id, code: r.code, expires_in: r.expires_in });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(A, limit, async (c) => {
        try {
            noStore(c);
            const { session, via, ...b } = await body(c);
            const actor = agentActor(c, db, session, allowed);
            return c.json({ item: await logins.create(actor, b, viaOf(via, "api"), agentGuard(c, db, actor, allowed)) }, 201);
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.put(`${A}/:id`, limit, async (c) => {
        try {
            noStore(c);
            const { session, via, expect_revision, ...b } = await body(c);
            const actor = agentActor(c, db, session, allowed);
            return c.json({ item: await logins.update(actor, c.req.param("id"), b, expect_revision, viaOf(via, "api"), agentGuard(c, db, actor, allowed)) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    return logins;
}
