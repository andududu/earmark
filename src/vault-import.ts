import { randomBytes, timingSafeEqual } from "node:crypto";
import { isUtf8 } from "node:buffer";
import zlib from "node:zlib";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cookieUser } from "./auth.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import type { DB } from "./db.js";
import { VAULT_MAX_SECRET_BYTES } from "./vault-crypto.js";
import { LoginError, MAX_CUSTOM, MAX_ORIGINS, MAX_TAGS, normalizeOrigin, normalizeTotp, type Actor, type ItemInput, type LoginItem, type Logins } from "./vault-logins.js";
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PREVIEWS = 4;
const MAX_ITEMS = 20000;
const MAX_VALUE = 1024, MAX_TITLE = 200, MAX_LABEL = 100, MAX_TAG = 40;
export const FORMATS = ["bitwarden-json", "bitwarden-csv", "1password-1pux", "1password-csv"] as const;
export type ImportFormat = typeof FORMATS[number];
export type DuplicateChoice = "skip" | "replace" | "keep";
export class ImportError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 413 = 400) {
        super(message);
        this.name = "ImportError";
    }
}
export interface ParsedItem {
    export_index: number;
    title: string;
    supplied_title: boolean;
    origins: string[];
    folder: string | null;
    tags: string[];
    username: string | null;
    password: string | null;
    totp: string | null;
    notes: string | null;
    fields: {
        label: string;
        value: string;
        hidden: boolean;
    }[];
}
export interface ItemIssue {
    index: number;
    title: string;
    problem: string;
    field?: string;
}
export interface ParseResult {
    format: ImportFormat;
    items: ParsedItem[];
    skipped: Record<string, number>;
    unimported: ItemIssue[];
    issues: ItemIssue[];
}
export function readZipEntry(buf: Buffer, name: string, limits: {
    maxEntries?: number;
    maxBytes?: number;
    maxRatio?: number;
    entryNames?: string[];
} = {}): Buffer {
    const maxEntries = limits.maxEntries ?? 10000, maxBytes = limits.maxBytes ?? 64 * 1024 * 1024, maxRatio = limits.maxRatio ?? 100;
    const bad = (why = "This is not a readable .1pux file."): never => { throw new ImportError(why); };
    if (buf.length < 22)
        bad();
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--)
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    if (eocd < 0)
        bad();
    const entries = buf.readUInt16LE(eocd + 10), cdSize = buf.readUInt32LE(eocd + 12), cdOffset = buf.readUInt32LE(eocd + 16);
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff)
        bad("ZIP64 archives are not supported.");
    if (entries > maxEntries)
        bad("This archive has too many entries.");
    if (cdOffset + cdSize > eocd)
        bad();
    let p = cdOffset, result: Buffer | undefined;
    for (let n = 0; n < entries; n++) {
        if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50)
            bad();
        const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16);
        const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
        const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
        const local = buf.readUInt32LE(p + 42);
        if (p + 46 + nlen > eocd)
            bad();
        const entryName = buf.toString("utf8", p + 46, p + 46 + nlen);
        limits.entryNames?.push(entryName);
        p += 46 + nlen + xlen + clen;
        if (entryName !== name)
            continue;
        if (flags & 1)
            bad("Encrypted archives are not supported.");
        if (csize === 0xffffffff || usize === 0xffffffff)
            bad("ZIP64 archives are not supported.");
        if (usize > maxBytes)
            bad("The export inside this archive is too large.");
        if (method !== 0 && method !== 8)
            bad("This archive uses an unsupported compression method.");
        if (method === 0 && csize !== usize)
            bad();
        if (usize > Math.max(csize, 1) * maxRatio)
            bad("This archive expands too far to be an export.");
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50)
            bad();
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        if (start + csize > buf.length)
            bad();
        const raw = buf.subarray(start, start + csize);
        let out: Buffer;
        if (method === 0)
            out = Buffer.from(raw);
        else {
            try {
                out = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) });
            }
            catch {
                return bad();
            }
        }
        if (out.length !== usize || zlib.crc32(out) !== crc)
            bad();
        if (result)
            bad("This archive has duplicate export entries.");
        result = out;
    }
    if (result)
        return result;
    return bad("This archive has no export.data; is it a 1Password .1pux export?");
}
export function parseCsv(text: string, maxRows = MAX_ITEMS + 1): string[][] {
    if (text.charCodeAt(0) === 0xfeff)
        text = text.slice(1);
    const rows: string[][] = [];
    let row: string[] = [], field = "", quoted = false, i = 0;
    const endRow = () => {
        row.push(field);
        field = "";
        if (!(row.length === 1 && row[0] === "")) {
            if (rows.length >= maxRows)
                throw new ImportError("This file has too many rows to be an export.");
            rows.push(row);
        }
        row = [];
    };
    while (i < text.length) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i += 2;
                    continue;
                }
                quoted = false;
                i++;
                continue;
            }
            field += ch;
            i++;
            continue;
        }
        if (ch === '"' && field === "") {
            quoted = true;
            i++;
            continue;
        }
        if (ch === ",") {
            row.push(field);
            field = "";
            i++;
            continue;
        }
        if (ch === "\r" && text[i + 1] === "\n") {
            endRow();
            i += 2;
            continue;
        }
        if (ch === "\n" || ch === "\r") {
            endRow();
            i++;
            continue;
        }
        field += ch;
        i++;
    }
    if (quoted)
        throw new ImportError("This CSV file ends inside a quoted field.");
    if (field !== "" || row.length)
        endRow();
    return rows;
}
function json(buf: Buffer, what: string): any {
    const text = utf8(buf);
    try {
        return JSON.parse(text);
    }
    catch {
        throw new ImportError(`This is not a valid ${what}.`);
    }
}
function utf8(buf: Buffer): string {
    if (!isUtf8(buf))
        throw new ImportError("This export is not valid UTF-8. Keep the source file and export it again without changing its encoding.");
    const s = buf.toString("utf8");
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
const str = (v: unknown): string | null => typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "boolean" ? String(v) : null;
const arr = (v: unknown): any[] => Array.isArray(v) ? v : [];
const obj = (v: unknown): any => v && typeof v === "object" && !Array.isArray(v) ? v : {};
interface RawItem {
    title: string | null;
    sites: string[];
    folder: string | null;
    tags: string[];
    username: string | null;
    password: string | null;
    totp: string | null;
    notes: string | null;
    fields: {
        label: string | null;
        value: string | null;
        hidden: boolean;
    }[];
    omitted: {
        field: string;
        problem: string;
    }[];
}
type RawOutcome = {
    item: RawItem;
} | {
    skip: string;
    title: string | null;
};
const emptyRaw = (): RawItem => ({ title: null, sites: [], folder: null, tags: [], username: null, password: null, totp: null, notes: null, fields: [], omitted: [] });
const filled = (v: unknown): boolean => v !== null && v !== undefined && v !== "" &&
    (!Array.isArray(v) || v.some(filled)) && (typeof v !== "object" || Array.isArray(v) || Object.values(v).some(filled));
const fieldName = (s: string): string => label(s, MAX_LABEL) || "unnamed field";
function omitted(raw: RawItem, field: string, kind?: string): void {
    raw.omitted.push({ field: fieldName(field), problem: `Not imported${kind ? ` (${fieldName(kind)})` : ""}.` });
}
function unknown(raw: RawItem, source: unknown, known: string[], prefix = ""): void {
    if (filled(source) && (typeof source !== "object" || Array.isArray(source))) {
        omitted(raw, prefix.replace(/\.$/, "") || "data", "non-object value");
        return;
    }
    for (const [key, value] of Object.entries(obj(source)))
        if (!known.includes(key) && filled(value))
            omitted(raw, prefix + key);
}
function scalar(raw: RawItem, value: unknown, field: string): string | null {
    const text = str(value);
    if (text === null && filled(value))
        omitted(raw, field, "non-text value");
    return text;
}
function list(raw: RawItem, value: unknown, field: string): any[] {
    if (!Array.isArray(value) && filled(value))
        omitted(raw, field, "non-list value");
    return arr(value);
}
const BW_META = ["id", "organizationId", "collectionIds", "revisionDate", "creationDate", "deletedDate", "reprompt", "object"];
const OP_META = ["uuid", "id", "createdAt", "updatedAt", "trashedAt", "version", "itemVersion", "changerUuid", "createdBy", "updatedBy"];
function csvOmissions(raw: RawItem, header: string[], row: string[], known: Set<number>): void {
    row.forEach((value, i) => {
        if (value && !known.has(i))
            omitted(raw, header[i]?.trim() || `column ${i + 1}`);
    });
}
const BITWARDEN_TYPES: Record<number, string> = { 1: "login", 2: "secure-note", 3: "card", 4: "identity", 5: "ssh-key" };
function bitwardenJson(buf: Buffer, root: RawItem): RawOutcome[] {
    const data = json(buf, "Bitwarden JSON export");
    if (!data || typeof data !== "object" || Array.isArray(data))
        throw new ImportError("This is not a Bitwarden JSON export.");
    if (data.encrypted === true || data.passwordProtected === true)
        throw new ImportError("This Bitwarden export is encrypted. Export it again as unencrypted .json; password-protected exports are not supported yet.");
    if (!Array.isArray(data.items))
        throw new ImportError("This is not a Bitwarden JSON export (it has no items).");
    unknown(root, data, ["encrypted", "passwordProtected", "folders", "items"]);
    const folders = new Map<string, string>();
    for (const f of list(root, data.folders, "folders")) {
        unknown(root, f, ["id", "name"], "folders.");
        const id = str(obj(f).id), name = scalar(root, obj(f).name, "folders.name");
        if (id && name)
            folders.set(id, name);
    }
    return data.items.map((entry: unknown): RawOutcome => {
        const it = obj(entry);
        const type = BITWARDEN_TYPES[it.type as number] ?? "other";
        if (type !== "login" && type !== "secure-note")
            return { skip: type, title: str(it.name) };
        const login = obj(it.login), raw = emptyRaw();
        unknown(raw, it, [...BW_META, "type", "name", "folderId", "notes", "login", "fields", "favorite", "secureNote"]);
        if (filled(it.login) && (typeof it.login !== "object" || Array.isArray(it.login)))
            omitted(raw, "login");
        unknown(raw, login, ["username", "password", "totp", "uris", "passwordRevisionDate"], "login.");
        unknown(raw, it.secureNote, ["type"], "secureNote.");
        if (filled(it.secureNote) && (typeof it.secureNote !== "object" || Array.isArray(it.secureNote)))
            omitted(raw, "secureNote");
        if (filled(obj(it.secureNote).type) && obj(it.secureNote).type !== 0)
            omitted(raw, "secureNote.type", "unknown type");
        if (filled(it.reprompt) && it.reprompt !== 0 && it.reprompt !== false)
            omitted(raw, "reprompt");
        raw.title = scalar(raw, it.name, "title");
        raw.folder = folders.get(str(it.folderId) ?? "") ?? null;
        if (filled(it.folderId) && !raw.folder)
            omitted(raw, "folder");
        raw.notes = scalar(raw, it.notes, "notes");
        raw.username = scalar(raw, login.username, "username");
        raw.password = scalar(raw, login.password, "password");
        raw.totp = scalar(raw, login.totp, "totp");
        for (const u of list(raw, login.uris, "login.uris")) {
            unknown(raw, u, ["uri", "match"], "login.uris.");
            const uri = scalar(raw, obj(u).uri, "login.uris.uri");
            if (uri)
                raw.sites.push(uri);
            else if (filled(u))
                omitted(raw, "login.uris.uri");
        }
        for (const f of list(raw, it.fields, "fields")) {
            const fo = obj(f), name = str(fo.name) || "custom field";
            unknown(raw, fo, ["name", "value", "type", "linkedId"], `${name}.`);
            if (fo.type === 3) {
                if (filled(fo.value))
                    omitted(raw, name, "linked field value");
                continue;
            }
            if (fo.type !== undefined && ![0, 1, 2].includes(fo.type))
                omitted(raw, name, "unknown custom field type");
            const value = scalar(raw, fo.value, name);
            raw.fields.push({ label: scalar(raw, fo.name, "field name"), value, hidden: fo.type === 1 });
            if (!Object.keys(fo).length && filled(f))
                omitted(raw, "custom field");
        }
        if (it.favorite === true)
            raw.tags.push("favorite");
        else if (filled(it.favorite) && it.favorite !== false)
            omitted(raw, "favorite");
        return { item: raw };
    });
}
function columns(header: string[], aliases: Record<string, string[]>): {
    at: Record<string, number>;
    extra: {
        i: number;
        label: string;
    }[];
} {
    const lower = header.map(h => h.trim().toLowerCase());
    const at: Record<string, number> = {}, used = new Set<number>();
    for (const [key, names] of Object.entries(aliases)) {
        const i = lower.findIndex((h, n) => !used.has(n) && names.includes(h));
        if (i >= 0) {
            at[key] = i;
            used.add(i);
        }
    }
    return { at, extra: header.map((label, i) => ({ i, label: label.trim() })).filter(c => !used.has(c.i) && c.label) };
}
const BITWARDEN_CSV = {
    folder: ["folder"], favorite: ["favorite"], type: ["type"], name: ["name"], notes: ["notes"], fields: ["fields"],
    reprompt: ["reprompt"], uri: ["login_uri"], username: ["login_username"], password: ["login_password"], totp: ["login_totp"],
};
function bitwardenCsv(buf: Buffer): RawOutcome[] {
    const [header, ...rows] = parseCsv(utf8(buf));
    if (!header)
        throw new ImportError("This CSV file is empty.");
    const { at } = columns(header, BITWARDEN_CSV);
    if (at.name === undefined || at.uri === undefined)
        throw new ImportError("This is not a Bitwarden CSV export (it needs name and login_uri columns).");
    const cell = (r: string[], k: string) => at[k] === undefined ? null : (r[at[k]] ?? null);
    return rows.map((r): RawOutcome => {
        const type = (cell(r, "type") ?? "login").trim().toLowerCase() || "login";
        if (type !== "login" && type !== "note")
            return { skip: ["card", "identity", "ssh-key"].includes(type) ? type : "other", title: cell(r, "name") };
        const raw = emptyRaw();
        csvOmissions(raw, header, r, new Set(Object.values(at)));
        if (cell(r, "reprompt") && !/^(0|false)$/i.test(cell(r, "reprompt")!))
            omitted(raw, "reprompt");
        raw.title = cell(r, "name");
        raw.folder = cell(r, "folder");
        raw.notes = cell(r, "notes");
        raw.username = cell(r, "username");
        raw.password = cell(r, "password");
        raw.totp = cell(r, "totp");
        raw.sites = (cell(r, "uri") ?? "").split(/[,\n]/).map(s => s.trim()).filter(Boolean);
        for (const line of (cell(r, "fields") ?? "").split(/\r?\n/)) {
            if (!line.trim())
                continue;
            const colon = line.indexOf(": ");
            raw.fields.push(colon >= 0 ? { label: line.slice(0, colon), value: line.slice(colon + 2), hidden: true } : { label: null, value: line, hidden: true });
        }
        if (cell(r, "favorite") === "1")
            raw.tags.push("favorite");
        else if (cell(r, "favorite") && cell(r, "favorite") !== "0")
            omitted(raw, "favorite", "unreadable flag");
        return { item: raw };
    });
}
const OP_CATEGORIES: Record<string, string> = {
    "001": "login", "002": "card", "003": "secure-note", "004": "identity", "005": "password", "006": "document",
    "100": "software-license", "101": "bank-account", "102": "database", "103": "driver-license", "104": "outdoor-license",
    "105": "membership", "106": "passport", "107": "reward-program", "108": "social-security-number", "109": "wireless-router",
    "110": "server", "111": "email-account", "112": "api-credential", "113": "medical-record", "114": "ssh-key", "115": "crypto-wallet",
};
const OP_IMPORTED = new Set(["login", "password", "secure-note"]);
const OP_SCALARS = new Set(["string", "concealed", "totp", "url", "phone", "date", "monthYear", "creditCardNumber", "menu", "gender"]);
function opValue(raw: RawItem, value: unknown, name: string): {
    text: string | null;
    kind: string;
} {
    const entries = Object.entries(obj(value));
    if (entries.length !== 1) {
        if (filled(value))
            omitted(raw, name, "multiple or unreadable typed values");
        return { text: null, kind: "" };
    }
    const [kind, inner] = entries[0];
    if (kind === "email") {
        if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
            unknown(raw, inner, ["email_address"], `${name}.`);
            return { text: scalar(raw, obj(inner).email_address, name), kind };
        }
        return { text: scalar(raw, inner, name), kind };
    }
    if (!OP_SCALARS.has(kind)) {
        if (filled(inner))
            omitted(raw, name, kind);
        return { text: null, kind };
    }
    return { text: scalar(raw, inner, name), kind };
}
function onePux(buf: Buffer, root: RawItem): RawOutcome[] {
    const entryNames: string[] = [];
    const data = json(readZipEntry(buf, "export.data", { entryNames }), "1Password .1pux export");
    if (!data || !Array.isArray(data.accounts))
        throw new ImportError("This is not a 1Password .1pux export (it has no accounts).");
    if (entryNames.includes("export.attributes")) {
        const attributes = json(readZipEntry(buf, "export.attributes"), "1Password export attributes");
        unknown(root, attributes, ["version", "createdAt", "description"], "export.attributes.");
    }
    if (entryNames.some(n => n.startsWith("files/") && !n.endsWith("/")))
        omitted(root, "files", "archive attachments");
    if (entryNames.some(n => n !== "export.data" && n !== "export.attributes" && !n.startsWith("files/") && !n.endsWith("/")))
        omitted(root, "archive entries", "unknown archive content");
    unknown(root, data, ["accounts"]);
    const out: RawOutcome[] = [];
    for (const account of data.accounts) {
        unknown(root, account, ["attrs", "vaults"], "account.");
        unknown(root, obj(account).attrs, ["accountName", "name", "uuid", "domain", "email", "avatar", "type"], "account.attrs.");
        for (const vault of list(root, obj(account).vaults, "account.vaults")) {
            unknown(root, vault, ["attrs", "items"], "vault.");
            unknown(root, obj(vault).attrs, ["uuid", "name", "desc", "type", "avatar"], "vault.attrs.");
            if (filled(obj(obj(vault).attrs).desc))
                omitted(root, "vault description");
            const vaultName = scalar(root, obj(obj(vault).attrs).name, "vault name");
            for (const entry of list(root, obj(vault).items, "vault.items")) {
                if (out.length > MAX_ITEMS)
                    throw new ImportError("This export has too many items.");
                const it = obj(entry), details = obj(it.details), overview = obj(it.overview);
                if (it.state === "trashed") {
                    out.push({ skip: "trashed", title: str(overview.title) });
                    continue;
                }
                const type = OP_CATEGORIES[str(it.categoryUuid) ?? ""] ?? "other";
                if (!OP_IMPORTED.has(type)) {
                    out.push({ skip: type, title: str(overview.title) });
                    continue;
                }
                const raw = emptyRaw();
                unknown(raw, it, [...OP_META, "categoryUuid", "state", "overview", "details", "favIndex"]);
                if (typeof it.favIndex === "number" && it.favIndex > 0)
                    raw.tags.push("favorite");
                else if (filled(it.favIndex) && it.favIndex !== 0)
                    omitted(raw, "favorite", "unreadable flag");
                if (filled(it.state) && !["active", "archived"].includes(it.state))
                    omitted(raw, "state", "unknown state");
                for (const [name, value] of [["details", it.details], ["overview", it.overview]] as const)
                    if (filled(value) && (typeof value !== "object" || Array.isArray(value)))
                        omitted(raw, name);
                unknown(raw, overview, ["title", "url", "urls", "tags", "ps", "pbe", "pgrng", "subtitle"], "overview.");
                unknown(raw, details, ["loginFields", "password", "notesPlain", "sections"], "details.");
                raw.title = scalar(raw, overview.title, "title");
                raw.folder = vaultName;
                raw.tags.push(...list(raw, overview.tags, "tags").map(t => scalar(raw, t, "tags")).filter((t): t is string => !!t));
                if (it.state === "archived")
                    raw.tags.push("archived");
                raw.notes = scalar(raw, details.notesPlain, "notes");
                for (const u of list(raw, overview.urls, "overview.urls")) {
                    unknown(raw, u, ["url", "label", "mode"], "overview.urls.");
                    const url = scalar(raw, obj(u).url, "overview.urls.url");
                    if (url)
                        raw.sites.push(url);
                    else if (filled(u))
                        omitted(raw, "overview.urls.url");
                }
                const primary = scalar(raw, overview.url, "overview.url");
                if (primary && !raw.sites.includes(primary))
                    raw.sites.unshift(primary);
                for (const f of list(raw, details.loginFields, "loginFields")) {
                    const fo = obj(f), name = str(fo.name) || "login field";
                    unknown(raw, fo, ["name", "value", "fieldType", "designation", "id", "inputTraits"], `${name}.`);
                    const value = scalar(raw, fo.value, name), designation = str(fo.designation);
                    if (value === null || value === "") {
                        if (!Object.keys(fo).length && filled(f))
                            omitted(raw, name);
                        continue;
                    }
                    if (designation === "username" && raw.username === null)
                        raw.username = value;
                    else if (designation === "password" && raw.password === null)
                        raw.password = value;
                    else
                        raw.fields.push({ label: scalar(raw, fo.name, "field name"), value, hidden: fo.fieldType === "P" });
                }
                const password = scalar(raw, details.password, "details.password");
                if (password) {
                    if (raw.password === null)
                        raw.password = password;
                    else if (password !== raw.password)
                        omitted(raw, "details.password", "additional password");
                }
                for (const section of list(raw, details.sections, "sections")) {
                    const so = obj(section);
                    unknown(raw, so, ["title", "name", "fields"], "section.");
                    for (const f of list(raw, so.fields, "section fields")) {
                        const fo = obj(f), name = str(fo.title) || str(so.title) || "section field";
                        unknown(raw, fo, ["title", "id", "value", "indexAtSource", "inputTraits", "guarded", "clipboardFilter", "multiline", "dontGenerate", "keyboard", "placeholder"], `${name}.`);
                        const { text, kind } = opValue(raw, fo.value, name);
                        if (text === null || text === "") {
                            if (!Object.keys(fo).length && filled(f))
                                omitted(raw, name);
                            continue;
                        }
                        if (kind === "totp" && raw.totp === null) {
                            raw.totp = text;
                            if (!filled(fo.title) || str(fo.title)?.trim().toLowerCase() === "one-time password")
                                continue;
                        }
                        raw.fields.push({ label: scalar(raw, fo.title, "field name") || scalar(raw, so.title, "section name"), value: text, hidden: kind === "concealed" || kind === "totp" });
                    }
                    if (!Object.keys(so).length && filled(section))
                        omitted(raw, "section");
                }
                out.push({ item: raw });
            }
        }
    }
    return out;
}
const ONEPASSWORD_CSV = {
    title: ["title", "name"], url: ["url", "website", "urls", "login url"], username: ["username", "user name", "login", "email"],
    password: ["password"], totp: ["otpauth", "one-time password", "otp", "totp"], notes: ["notes", "notesplain", "note"],
    tags: ["tags"], favorite: ["favorite"], archived: ["archived"], type: ["type", "category"],
};
function onePasswordCsv(buf: Buffer): RawOutcome[] {
    const [header, ...rows] = parseCsv(utf8(buf));
    if (!header)
        throw new ImportError("This CSV file is empty.");
    const { at, extra } = columns(header, ONEPASSWORD_CSV);
    if (at.title === undefined || (at.password === undefined && at.url === undefined))
        throw new ImportError("This is not a 1Password CSV export (it needs Title and Url or Password columns).");
    const cell = (r: string[], k: string) => at[k] === undefined ? null : (r[at[k]] ?? null);
    return rows.map((r): RawOutcome => {
        const type = (cell(r, "type") ?? "login").trim().toLowerCase() || "login";
        if (!["login", "password", "secure note", "secure-note"].includes(type))
            return { skip: ["card", "identity", "ssh-key", "document"].includes(type) ? type : "other", title: cell(r, "title") };
        const raw = emptyRaw();
        csvOmissions(raw, header, r, new Set([...Object.values(at), ...extra.map(c => c.i)]));
        raw.title = cell(r, "title");
        raw.sites = (cell(r, "url") ?? "").split(/[\n]/).map(s => s.trim()).filter(Boolean);
        raw.username = cell(r, "username");
        raw.password = cell(r, "password");
        raw.totp = cell(r, "totp");
        raw.notes = cell(r, "notes");
        raw.tags = (cell(r, "tags") ?? "").split(/[;,]/).map(s => s.trim()).filter(Boolean);
        for (const flag of ["favorite", "archived"])
            if (cell(r, flag) && !/^(true|false|1|0|yes|no)$/i.test(cell(r, flag)!))
                omitted(raw, flag, "unreadable flag");
        if (/^(true|1|yes)$/i.test(cell(r, "archived") ?? ""))
            raw.tags.push("archived");
        if (/^(true|1|yes)$/i.test(cell(r, "favorite") ?? ""))
            raw.tags.push("favorite");
        for (const c of extra) {
            const v = r[c.i];
            if (v)
                raw.fields.push({ label: c.label, value: v, hidden: true });
        }
        return { item: raw };
    });
}
const wellFormed = (s: string): boolean => (s as any).isWellFormed();
const label = (s: string, max: number): string => ((s as any).toWellFormed() as string).trim().slice(0, max).trim();
const hostOf = (origin: string): string => { try {
    return new URL(origin).host;
}
catch {
    return origin;
} };
function fit(raw: RawItem, index: number, issues: ItemIssue[]): ParsedItem {
    let title = raw.title ? label(raw.title, MAX_TITLE) : "";
    const problem = (p: string, field?: string) => issues.push({ index, title: title || "(untitled)", problem: p, ...(field ? { field } : {}) });
    for (const issue of raw.omitted)
        problem(issue.problem, issue.field);
    if (raw.title && label(raw.title, MAX_TITLE) !== raw.title.trim())
        problem("The title was shortened or repaired.", "title");
    const origins: string[] = [];
    let unreadable = 0;
    for (const site of raw.sites) {
        try {
            const o = normalizeOrigin(site);
            const address = site.trim();
            const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(address) ? address : `https://${address}`);
            if (url.username || url.password)
                problem("Credentials embedded in a site address were not copied.", "site credentials");
            if (!origins.includes(o))
                origins.push(o);
        }
        catch {
            unreadable++;
        }
    }
    if (!title)
        title = origins.length ? hostOf(origins[0]) : "Untitled";
    if (unreadable)
        problem(unreadable === 1 ? "A site could not be read as a web address and was left out." : `${unreadable} sites could not be read as web addresses and were left out.`, "origins");
    if (origins.length > MAX_ORIGINS) {
        problem(`Only the first ${MAX_ORIGINS} sites were kept.`, "origins");
        origins.length = MAX_ORIGINS;
    }
    if (raw.tags.some(t => label(t, MAX_TAG) !== t.trim()))
        problem("A tag was shortened or repaired.", "tags");
    const tags = [...new Set(raw.tags.map(t => label(t, MAX_TAG)).filter(Boolean))];
    if (tags.length > MAX_TAGS) {
        problem(`Only the first ${MAX_TAGS} tags were kept.`, "tags");
        tags.length = MAX_TAGS;
    }
    if (raw.folder && label(raw.folder, MAX_LABEL) !== raw.folder.trim())
        problem("The folder name was shortened or repaired.", "folder");
    const folder = raw.folder && label(raw.folder, MAX_LABEL) || null;
    const secret = (v: string | null, field: string, max: number, bytes = false): string | null => {
        if (v === null || v === "")
            return null;
        if (!wellFormed(v)) {
            problem("It contains a broken character, so it was left out.", field);
            return null;
        }
        if (bytes ? Buffer.byteLength(v, "utf8") > max : v.length > max) {
            problem(`It is longer than the vault allows (${max} ${bytes ? "bytes" : "characters"}), so it was left out.`, field);
            return null;
        }
        return v;
    };
    const username = secret(raw.username, "username", MAX_VALUE);
    const password = secret(raw.password, "password", MAX_VALUE);
    const notes = secret(raw.notes, "notes", VAULT_MAX_SECRET_BYTES, true);
    const fields: ParsedItem["fields"] = [];
    for (const f of raw.fields) {
        if (f.label && label(f.label, MAX_LABEL) !== f.label.trim())
            problem("A field name was shortened or repaired.", "field name");
        const value = f.value === null ? "" : secret(f.value, "field", MAX_VALUE) ?? (f.value === "" ? "" : null);
        if (value === null)
            continue;
        fields.push({ label: f.label && label(f.label, MAX_LABEL) || `Field ${fields.length + 1}`, value, hidden: f.hidden });
    }
    let totp: string | null = null;
    const seed = secret(raw.totp, "totp", MAX_VALUE);
    if (seed !== null) {
        try {
            totp = normalizeTotp(seed);
        }
        catch {
            fields.unshift({ label: "One-time password (unsupported type)", value: seed, hidden: true });
            problem("The one-time password is not a time-based (TOTP) secret, so it was kept as a hidden field.", "totp");
        }
    }
    if (fields.length > MAX_CUSTOM) {
        problem(`Only the first ${MAX_CUSTOM} custom fields were kept.`, "fields");
        fields.length = MAX_CUSTOM;
    }
    return { export_index: index, title, supplied_title: !!raw.title?.trim(), origins, folder, tags, username, password, totp, notes, fields };
}
export function detectFormat(buf: Buffer, filename?: string | null): ImportFormat {
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)
        return "1password-1pux";
    const head = buf.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (head.startsWith("{"))
        return "bitwarden-json";
    const first = head.split(/\r?\n/, 1)[0].toLowerCase();
    if (first.includes("login_uri") || first.includes("login_password"))
        return "bitwarden-csv";
    if (/\.1pux$/i.test(filename ?? ""))
        return "1password-1pux";
    return "1password-csv";
}
export function parseExport(buf: Buffer, format: ImportFormat | "auto" = "auto", filename?: string | null): ParseResult {
    if (!Buffer.isBuffer(buf) || !buf.length)
        throw new ImportError("The file is empty.");
    if (buf.length > IMPORT_MAX_BYTES)
        throw new ImportError("Exports are limited to 20 MB.", 413);
    const fmt = format === "auto" ? detectFormat(buf, filename) : format;
    if (!FORMATS.includes(fmt))
        throw new ImportError(`Unknown format; use one of ${FORMATS.join(", ")}.`);
    const root = emptyRaw();
    const outcomes = fmt === "bitwarden-json" ? bitwardenJson(buf, root) : fmt === "bitwarden-csv" ? bitwardenCsv(buf)
        : fmt === "1password-1pux" ? onePux(buf, root) : onePasswordCsv(buf);
    if (outcomes.length > MAX_ITEMS)
        throw new ImportError("This export has too many items.");
    const items: ParsedItem[] = [], skipped: Record<string, number> = {}, unimported: ItemIssue[] = [], issues: ItemIssue[] = [];
    for (const issue of root.omitted)
        issues.push({ index: -1, title: "Export", ...issue });
    for (const [index, o] of outcomes.entries()) {
        if ("skip" in o) {
            skipped[o.skip] = (skipped[o.skip] ?? 0) + 1;
            unimported.push({ index, title: o.title ? label(o.title, MAX_TITLE) : "Untitled", field: "item", problem: `Not imported (${o.skip}).` });
            continue;
        }
        items.push(fit(o.item, index, issues));
    }
    return { format: fmt, items, skipped, unimported, issues };
}
const OWNER: Actor = { kind: "owner", handle: null, machine: null, session: null };
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function cliActor(machine: string, env: Record<string, string | undefined> = process.env): Actor {
    const session = [env.CLAUDE_CODE_SESSION_ID, env.CODEX_THREAD_ID].find(s => typeof s === "string" && SESSION.test(s));
    return { kind: "owner", handle: "cli", machine, session: session?.toLowerCase() ?? null };
}
export interface ReplacementPlan {
    overwrite: string[];
    preserve: string[];
    full_entry_restore: false;
    password_history: true;
}
export interface Duplicate {
    index: number;
    title: string;
    origin: string;
    username: string | null;
    existing: {
        id: string;
        title: string;
    };
    replacement: ReplacementPlan;
    source_index?: number;
}
export interface Preview {
    preview_id: string;
    format: ImportFormat;
    expires_at: string;
    counts: {
        items: number;
        logins: number;
        notes_only: number;
        with_password: number;
        with_totp: number;
        with_notes: number;
        with_fields: number;
        duplicates: number;
        skipped: number;
    };
    skipped: Record<string, number>;
    duplicates: Duplicate[];
    issues: ItemIssue[];
    notices: string[];
}
export interface CommitResult {
    created: number;
    replaced: number;
    skipped_duplicates: number;
    failed: {
        index: number;
        title: string;
        error: string;
    }[];
    stopped: string | null;
    verification: {
        expected: number;
        verified: number;
        complete: boolean;
        missing: ItemIssue[];
        skipped: Record<string, number>;
    };
}
function findDuplicate(existing: LoginItem[], item: ParsedItem): {
    origin: string;
    match: LoginItem;
} | null {
    for (const origin of item.origins) {
        const match = existing.find(e => e.origins.includes(origin) && (e.username ?? null) === item.username);
        if (match)
            return { origin, match };
    }
    return null;
}
const input = (p: ParsedItem): ItemInput => ({
    title: p.title, origins: p.origins, folder: p.folder, tags: p.tags, username: p.username,
    password: p.password, totp: p.totp, notes: p.notes, fields: p.fields,
});
function supplied(p: ParsedItem, field: "title" | "origins" | "folder" | "tags" | "username" | "password" | "totp" | "notes"): boolean {
    return field === "title" ? p.supplied_title : Array.isArray(p[field]) ? p[field].length > 0 : p[field] !== null && p[field] !== "";
}
function replacementPlan(p: ParsedItem, customLabels: string[]): ReplacementPlan {
    const overwrite: string[] = [], preserve: string[] = [];
    for (const field of ["title", "origins", "folder", "tags", "username", "password", "totp", "notes"] as const)
        (supplied(p, field) ? overwrite : preserve).push(field);
    const incoming = p.fields.filter(f => f.value !== "");
    for (const name of customLabels)
        (incoming.some(f => f.label === name) ? overwrite : preserve).push(`custom: ${name}`);
    for (const f of incoming)
        if (!customLabels.includes(f.label))
            overwrite.push(`custom: ${f.label}`);
    return { overwrite, preserve, full_entry_restore: false, password_history: true };
}
function sourceDuplicates(items: ParsedItem[]): Map<number, {
    index: number;
    origin: string;
}> {
    const seen = new Map<string, number>(), duplicates = new Map<number, {
        index: number;
        origin: string;
    }>();
    items.forEach((item, index) => {
        for (const origin of item.origins) {
            const key = JSON.stringify([origin, item.username]), earlier = seen.get(key);
            if (earlier !== undefined && !duplicates.has(index))
                duplicates.set(index, { index: earlier, origin });
            if (earlier === undefined)
                seen.set(key, index);
        }
    });
    return duplicates;
}
async function replacementInput(logins: Logins, p: ParsedItem, live: LoginItem, actor: Actor, guard: () => boolean): Promise<{
    patch: ItemInput;
    expected: ParsedItem;
}> {
    const patch: ItemInput = {}, expected: ParsedItem = { ...p,
        title: p.supplied_title ? p.title : live.title,
        origins: p.origins.length ? p.origins : live.origins, folder: p.folder ?? live.folder,
        tags: p.tags.length ? p.tags : live.tags, username: p.username ?? live.username };
    for (const field of ["title", "origins", "folder", "tags", "username", "password", "totp", "notes"] as const)
        if (supplied(p, field))
            patch[field] = p[field];
    const incoming = p.fields.filter(f => f.value !== "");
    expected.fields = [];
    if (incoming.length) {
        const names = new Set<string>();
        for (const f of incoming) {
            if (names.has(f.label) || live.fields.custom.filter(c => c.label === f.label).length > 1)
                throw new LoginError("Custom field labels are ambiguous; review them before replacing this login.", 409);
            names.add(f.label);
        }
        const merged: ParsedItem["fields"] = [];
        for (const f of live.fields.custom)
            merged.push({ label: f.label, hidden: f.hidden,
                value: (await logins.read(actor, live.id, `field-${f.n}`, "import", guard)).value });
        for (const f of incoming) {
            const at = merged.findIndex(old => old.label === f.label);
            if (at < 0)
                merged.push(f);
            else
                merged[at] = f;
        }
        if (merged.length > MAX_CUSTOM)
            throw new LoginError("The merged custom fields exceed the vault limit; review them before replacing this login.", 400);
        patch.fields = merged;
        expected.fields = merged;
    }
    return { patch, expected };
}
export class VaultImporter {
    private readonly held = new Map<string, {
        principal: string;
        result: ParseResult;
        expires: number;
        targets: Map<number, {
            id: string;
            revision: number;
        }>;
    }>();
    constructor(private readonly logins: Logins, private readonly now: () => number = Date.now) { }
    private sweep(): void {
        const t = this.now();
        for (const [id, p] of this.held)
            if (p.expires <= t)
                this.held.delete(id);
    }
    preview(buf: Buffer, format: ImportFormat | "auto", principal: string, filename?: string | null): Preview {
        const result = parseExport(buf, format, filename);
        if (!result.items.length && !Object.keys(result.skipped).length && !result.issues.length)
            throw new ImportError("This export has no items.");
        this.sweep();
        while (this.held.size >= MAX_PREVIEWS)
            this.held.delete(this.held.keys().next().value!);
        const id = randomBytes(16).toString("hex"), expires = this.now() + PREVIEW_TTL_MS;
        const existing = this.logins.list();
        const expectedTargets = new Map<number, {
            id: string;
            revision: number;
        }>();
        const duplicates: Duplicate[] = [], fileDuplicates = sourceDuplicates(result.items);
        const targets = new Map<string, number>();
        result.items.forEach((item, index) => {
            const d = findDuplicate(existing, item), file = fileDuplicates.get(index);
            const earlier = file?.index ?? (d ? targets.get(d.match.id) : undefined);
            if (d || earlier !== undefined) {
                const prior = earlier === undefined ? null : result.items[earlier];
                duplicates.push({ index: item.export_index, title: item.title, origin: d?.origin ?? file!.origin, username: item.username,
                    existing: d ? { id: d.match.id, title: d.match.title } : { id: `import-row-${prior!.export_index + 1}`, title: prior!.title },
                    replacement: replacementPlan(item, d ? d.match.fields.custom.map(f => f.label) : prior!.fields.map(f => f.label)),
                    ...(earlier === undefined ? {} : { source_index: prior!.export_index }) });
            }
            if (d) {
                if (!targets.has(d.match.id))
                    targets.set(d.match.id, index);
                expectedTargets.set(index, { id: d.match.id, revision: d.match.revision });
            }
        });
        this.held.set(id, { principal, result, expires, targets: expectedTargets });
        const n = (pred: (i: ParsedItem) => boolean) => result.items.filter(pred).length;
        return {
            preview_id: id, format: result.format, expires_at: new Date(expires).toISOString(),
            counts: {
                items: result.items.length,
                logins: n(i => i.origins.length > 0 || i.username !== null || i.password !== null),
                notes_only: n(i => !i.origins.length && i.username === null && i.password === null),
                with_password: n(i => i.password !== null), with_totp: n(i => i.totp !== null),
                with_notes: n(i => i.notes !== null), with_fields: n(i => i.fields.length > 0),
                duplicates: duplicates.length, skipped: Object.values(result.skipped).reduce((a, b) => a + b, 0),
            },
            skipped: result.skipped, duplicates, issues: result.issues,
            notices: ["Only each site's origin is kept, not its page path or site label. Source matching rules, linked-field definitions and section headings are not copied; linked fields use their underlying username or password. Generated item subtitles, vault/account avatars, exporter IDs, dates and sort order are not copied as vault content."],
        };
    }
    async commit(previewId: unknown, options: {
        duplicates?: unknown;
    }, principal: string, guard: () => boolean, actor: Actor = OWNER): Promise<CommitResult> {
        const choice = options.duplicates ?? "skip";
        if (choice !== "skip" && choice !== "replace" && choice !== "keep")
            throw new ImportError('duplicates must be "skip", "replace" or "keep".');
        this.sweep();
        const held = typeof previewId === "string" ? this.held.get(previewId) : undefined;
        if (!held || held.principal !== principal)
            throw new ImportError("That preview has expired or was already used; upload the file again.", 404);
        this.held.delete(previewId as string);
        const out: CommitResult = { created: 0, replaced: 0, skipped_duplicates: 0, failed: [], stopped: null,
            verification: { expected: held.result.items.length + held.result.unimported.length, verified: 0, complete: false, missing: [...held.result.issues, ...held.result.unimported], skipped: held.result.skipped } };
        const destinations = new Map<number, string>();
        const verifiedRevisions: {
            index: number;
            id: string;
            revision: number;
        }[] = [];
        const existing = this.logins.list();
        if (choice === "replace") {
            if (sourceDuplicates(held.result.items).size)
                throw new ImportError("Multiple entries in this file conflict; use keep both or correct the file and preview again.", 409);
            const targets = new Set<string>();
            for (const [index, item] of held.result.items.entries()) {
                const before = held.targets.get(index), current = findDuplicate(existing, item);
                if (before?.id !== current?.match.id || before?.revision !== current?.match.revision)
                    throw new ImportError("A replacement destination changed; upload the file for a fresh preview before replacing anything.", 409);
                if (current) {
                    if (targets.has(current.match.id))
                        throw new ImportError("Multiple entries target the same login; use keep both or correct the file and preview again.", 409);
                    targets.add(current.match.id);
                }
            }
        }
        const expectedItems = [...held.result.items];
        for (let index = 0; index < held.result.items.length; index++) {
            const item = held.result.items[index];
            const d = choice === "keep" ? null : findDuplicate(existing, item);
            try {
                if (d && choice === "skip") {
                    out.skipped_duplicates++;
                    destinations.set(index, d.match.id);
                    continue;
                }
                if (d) {
                    const live = this.logins.get(d.match.id);
                    if (!live || live.revision !== d.match.revision)
                        throw new LoginError("The login changed; upload the file for a fresh preview.", 409);
                    const replacement = await replacementInput(this.logins, item, live, actor, guard);
                    await this.logins.update(actor, live.id, replacement.patch, live.revision, "import", guard);
                    expectedItems[index] = replacement.expected;
                    destinations.set(index, live.id);
                    out.replaced++;
                }
                else {
                    const saved = await this.logins.create(actor, input(item), "import", guard);
                    existing.push(saved);
                    destinations.set(index, saved.id);
                    out.created++;
                }
            }
            catch (e) {
                if (e instanceof LoginError && (e.status === 503 || e.status === 401)) {
                    out.stopped = e.message;
                    break;
                }
                out.failed.push({ index: item.export_index, title: item.title, error: e instanceof LoginError ? e.message : "The vault could not save this item." });
            }
        }
        for (const [index, item] of expectedItems.entries()) {
            const id = destinations.get(index);
            const missing = (field: string, problem: string) => out.verification.missing.push({ index: item.export_index, title: item.title, field, problem });
            if (!id) {
                missing("item", "Not saved; keep the export.");
                continue;
            }
            const before = out.verification.missing.length;
            try {
                if (!guard())
                    throw new Error();
                const live = this.logins.get(id);
                if (!live)
                    throw new Error();
                for (const field of ["title", "origins", "folder", "tags", "username"] as const)
                    if (JSON.stringify(live[field]) !== JSON.stringify(item[field]))
                        missing(field, "Does not match the export.");
                for (const field of ["password", "totp", "notes"] as const) {
                    const expected = item[field];
                    if (expected !== null) {
                        try {
                            if ((await this.logins.read(actor, id, field, "import", guard)).value !== expected)
                                missing(field, "Read-back does not match the export.");
                        }
                        catch {
                            missing(field, "Could not read this field back from the vault.");
                        }
                    }
                }
                for (const [n, field] of item.fields.entries()) {
                    const meta = live.fields.custom.find(f => f.n === n + 1);
                    try {
                        if (!meta || meta.label !== field.label || meta.hidden !== field.hidden ||
                            (await this.logins.read(actor, id, `field-${n + 1}`, "import", guard)).value !== field.value)
                            missing(`custom field ${n + 1}`, "Read-back does not match the export.");
                    }
                    catch {
                        missing(`custom field ${n + 1}`, "Could not read this field back from the vault.");
                    }
                }
                if (!guard() || this.logins.get(id)?.revision !== live.revision)
                    throw new Error();
                if (out.verification.missing.length === before && !held.result.issues.some(i => i.index === item.export_index)) {
                    out.verification.verified++;
                    verifiedRevisions.push({ index, id, revision: live.revision });
                }
            }
            catch {
                missing("item", "Could not verify all fields by reading them back; keep the export.");
            }
        }
        for (const { index, id, revision } of verifiedRevisions) {
            if (!guard() || this.logins.get(id)?.revision !== revision) {
                out.verification.verified--;
                out.verification.missing.push({ index: held.result.items[index].export_index, title: held.result.items[index].title, field: "item", problem: "Changed during verification; keep the export." });
            }
        }
        const v = out.verification;
        v.complete = !out.stopped && !out.failed.length && !v.missing.length && !Object.values(v.skipped).some(Boolean) &&
            v.verified === v.expected && out.created + out.replaced + out.skipped_duplicates === v.expected;
        return out;
    }
    get size(): number { this.sweep(); return this.held.size; }
}
export async function runImport(importer: VaultImporter, buf: Buffer, opts: {
    file: string;
    format: ImportFormat | "auto";
    duplicates: DuplicateChoice;
    dryRun: boolean;
    actor: Actor;
}, print: (line: string) => void): Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}> {
    try {
        const p = importer.preview(buf, opts.format, "cli", opts.file);
        const c = p.counts;
        print(`format       ${p.format}`);
        print(`items        ${c.items} (${c.logins} logins, ${c.notes_only} notes only)`);
        print(`with         ${c.with_password} passwords · ${c.with_totp} TOTP · ${c.with_notes} notes · ${c.with_fields} with custom fields`);
        print(`skipped      ${c.skipped}${c.skipped ? " (" + Object.entries(p.skipped).map(([k, v]) => `${v} ${k}`).join(", ") + ")" : ""}`);
        print(`duplicates   ${c.duplicates} (same site and username as an existing login)`);
        for (const notice of p.notices)
            print(notice);
        for (const d of p.duplicates) {
            print(`  #${d.index + 1} ${d.title} · ${d.origin} → ${d.existing.title} (${d.existing.id})`);
            print(`    replace writes: ${d.replacement.overwrite.join(", ") || "none"}`);
            print(`    preserves: ${d.replacement.preserve.join(", ") || "none"}`);
            print("    Recovery: previous passwords only; a complete old entry cannot be restored.");
            if (d.source_index !== undefined)
                print(`    Conflicts with export entry #${d.source_index + 1}; Replace is refused. Use keep both or correct the file.`);
        }
        if (p.issues.length)
            print(`attention    ${p.issues.length}`);
        for (const i of p.issues)
            print(`  ${i.index < 0 ? "" : `#${i.index + 1} `}${i.title}${i.field ? ` [${i.field}]` : ""}: ${i.problem}`);
        if (opts.dryRun) {
            print("\ndry run: nothing was written");
            return { ok: true };
        }
        const r = await importer.commit(p.preview_id, { duplicates: opts.duplicates }, "cli", () => true, opts.actor);
        print(`\ncreated ${r.created} · replaced ${r.replaced} · skipped duplicates ${r.skipped_duplicates} · failed ${r.failed.length}`);
        for (const f of r.failed)
            print(`  #${f.index + 1} ${f.title}: ${f.error}`);
        for (const m of r.verification.missing)
            print(`  ${m.index < 0 ? "" : `#${m.index + 1} `}${m.title} [${m.field ?? "item"}]: ${m.problem}`);
        const accounted = r.created + r.replaced + r.skipped_duplicates;
        if (!r.verification.complete || r.failed.length || r.stopped || accounted !== c.items || r.verification.verified !== c.items || r.verification.expected !== c.items + c.skipped || c.skipped > 0 || p.issues.length > 0) {
            if (accounted !== c.items || r.verification.expected !== c.items + c.skipped || r.verification.verified !== c.items)
                print("The saved or verified count does not match the preview; not every entry is proven present.");
            print(`\nKeep the export file ${opts.file} protected. The import is incomplete; missing or unverified items and fields are listed above.`);
            return { ok: false, error: r.stopped ? `stopped early: ${r.stopped}` : "Import incomplete; keep the export file protected." };
        }
        print(`\nEvery entry was verified by reading it back from the vault. The export file is plaintext; you may delete ${opts.file} once you have a protected backup.`);
        return { ok: true };
    }
    catch (e) {
        print(`Keep the export file ${opts.file} protected; the import was not verified.`);
        return { ok: false, error: e instanceof ImportError || e instanceof LoginError ? e.message : "the import failed" };
    }
}
const noStore = (c: any): void => { c.header("Cache-Control", "private, no-store"); c.header("X-Frame-Options", "DENY"); };
function validUploadCsrf(c: any, principal: string): boolean {
    if (!/^(application\/octet-stream|multipart\/form-data)(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return false;
    const left = Buffer.from(c.req.header("x-earmark-csrf") ?? ""), right = Buffer.from(browserCsrf(principal));
    return left.length === right.length && timingSafeEqual(left, right);
}
function owner(c: any, db: DB, policy: () => BrowserOriginPolicy, csrf: (c: any, principal: string) => boolean = validBrowserCsrf): string {
    if (c.req.header("authorization"))
        throw new LoginError("Sign in to the dashboard; a token cannot use the owner vault routes.", 401);
    const principal = ownerBrowserSession(c, db);
    if (typeof principal !== "string" || !principal || !cookieUser(c, db))
        throw new LoginError("Sign in to the owner dashboard to use the vault.", 403);
    const origin = verifiedBrowserOrigin(c, policy());
    if (!origin || typeof origin.origin !== "string" || sameBrowserOrigin(c, origin) !== true)
        throw new LoginError("The vault needs the same-origin dashboard.", 403);
    if (c.req.method !== "GET" && csrf(c, principal) !== true)
        throw new LoginError("Vault CSRF verification failed.", 403);
    return principal;
}
const ownerGuard = (c: any, db: DB, principal: string) => () => !c.req.header("authorization") && ownerBrowserSession(c, db) === principal && !!cookieUser(c, db);
export function mountVaultImport(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    logins: Logins;
    now?: () => number;
}): VaultImporter {
    const importer = new VaultImporter(options.logins, options.now);
    const policy = options.originPolicy;
    const tooLarge = (c: any) => { noStore(c); return c.json({ error: "Exports are limited to 20 MB." }, 413); };
    const uploadLimit = bodyLimit({ maxSize: IMPORT_MAX_BYTES + 64 * 1024, onError: tooLarge });
    const smallLimit = bodyLimit({ maxSize: 64 * 1024, onError: c => { noStore(c); return c.json({ error: "Vault request is too large." }, 413); } });
    const fail = (c: any, e: unknown) => {
        const err = e instanceof ImportError || e instanceof LoginError ? e : new ImportError("The import could not be read.");
        return c.json({ error: err.message }, err.status);
    };
    app.post("/api/v1/vault/import/preview", uploadLimit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy, validUploadCsrf);
            let buf: Buffer, format = c.req.query("format") ?? "auto", filename = c.req.query("filename") ?? null;
            if (/^multipart\/form-data/i.test(c.req.header("content-type") ?? "")) {
                const form = await c.req.parseBody().catch(() => { throw new ImportError("The upload could not be read."); });
                const file = form.file;
                if (!(file instanceof File))
                    throw new ImportError('Send the export as the "file" field.');
                if (file.size > IMPORT_MAX_BYTES)
                    throw new ImportError("Exports are limited to 20 MB.", 413);
                buf = Buffer.from(await file.arrayBuffer());
                if (typeof form.format === "string" && form.format)
                    format = form.format;
                filename = file.name || filename;
            }
            else {
                buf = Buffer.from(await c.req.arrayBuffer());
            }
            owner(c, db, policy, validUploadCsrf);
            if (format !== "auto" && !FORMATS.includes(format as ImportFormat))
                throw new ImportError(`Unknown format; use one of ${FORMATS.join(", ")}.`);
            return c.json(importer.preview(buf, format as ImportFormat | "auto", principal, filename));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post("/api/v1/vault/import/commit", smallLimit, async (c) => {
        try {
            noStore(c);
            const principal = owner(c, db, policy);
            const b = await c.req.json().catch(() => undefined);
            if (!b || typeof b !== "object" || Array.isArray(b))
                throw new ImportError("Send a JSON object.");
            owner(c, db, policy);
            return c.json(await importer.commit(b.preview_id, { duplicates: b.duplicates }, principal, ownerGuard(c, db, principal)));
        }
        catch (e) {
            return fail(c, e);
        }
    });
    return importer;
}
