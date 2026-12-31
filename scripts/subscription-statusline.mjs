#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
const USAGE_FILE = process.env.EARMARK_CLAUDE_USAGE_FILE ?? join(homedir(), ".earmark", "claude-usage.json");
const STATE_DIR = join(dirname(USAGE_FILE), "claude-usage-sessions");
const ACCOUNT_FILE = join(dirname(USAGE_FILE), "claude-usage-account.json");
const ACCOUNT_TTL_MS = 15 * 60000;

const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR.startsWith("/") ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), ".claude");
const LOGIN_SETTLE_MS = 60000;
const LOG_FILE = join(dirname(USAGE_FILE), "claude-usage-capture.log");
const LOG_MAX = 512 * 1024;
const CLAUDE_BIN = process.env.EARMARK_CLAUDE_BIN;
const WEEK_S = 7 * 86400;
const SESSION_TTL_MS = 3 * 86400000;
const REFRESH_MS = 30 * 60000;
const STDIN_MAX = 256 * 1024;
const OWNER_ONLY = 0o600;
const OWNER_DIR = 0o700;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const SESSION = /^[A-Za-z0-9_-]{1,80}$/;
const TRANSCRIPT_TAIL = 256 * 1024;
const MODEL_NOTICE_MAX_MS = 8 * 86400000;
const MODEL_LIMITS_MAX = 6;
const LIMIT_NOTICE = /^You[’']ve hit your ([A-Za-z0-9][A-Za-z0-9 .-]{0,39}) limit \u00b7 resets ([A-Za-z0-9 :,()\/_+.-]{1,80})$/;
const NOT_A_MODEL = /^(?:weekly|session|5-hour|five-hour|daily|usage|monthly|monthly spend|spend|extra usage|channel's monthly spend)$/i;
const quit = () => process.exit(0);
let sessionTag = "-";
const tag = (email) => (email ? `acct:${createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 8)}` : "acct:none");
function log(outcome, detail = "") {
    try {
        mkdirSync(dirname(LOG_FILE), { recursive: true, mode: OWNER_DIR });
        try {
            if (statSync(LOG_FILE).size > LOG_MAX)
                renameSync(LOG_FILE, `${LOG_FILE}.1`);
        }
        catch {
        }
        appendFileSync(LOG_FILE, `${new Date().toISOString()} ${sessionTag} ${outcome}${detail ? ` ${detail}` : ""}\n`, { mode: OWNER_ONLY });
    }
    catch {
    }
}
function loginChangedAt() {
    let at = 0;
    
    try {
        at = Math.max(at, statSync(join(CONFIG_DIR, ".credentials.json")).mtimeMs);
    }
    catch {
    }
    return at;
}
function fingerprint(limits) {
    for (const bucket of ["seven_day", "five_hour"]) {
        const r = limits?.[bucket]?.resets_at;
        if (typeof r === "number" && Number.isFinite(r))
            return { bucket, resets_at: r };
    }
    return null;
}
function stillHeld(held, now) {
    if (!held)
        return false;
    if (!now || now.bucket !== held.bucket)
        return true;
    const d = now.resets_at - held.resets_at;
    if (Math.abs(d) <= 120)
        return true;
    return held.bucket === "seven_day" && d > 0 && Math.abs(d - Math.round(d / WEEK_S) * WEEK_S) <= 3600;
}
function readStdin() {
    const buf = Buffer.alloc(STDIN_MAX + 1);
    let total = 0;
    try {
        for (;;) {
            const n = readSync(0, buf, total, buf.length - total, null);
            if (n === 0)
                break;
            total += n;
            if (total > STDIN_MAX)
                return null;
        }
    }
    catch (error) {
        if (error?.code !== "EOF" && error?.code !== "EAGAIN")
            return null;
    }
    try {
        return JSON.parse(buf.subarray(0, total).toString("utf8"));
    }
    catch {
        return null;
    }
}
function quotaOnly(limits) {
    const num = (v, max) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined);
    const out = {};
    let kept = 0;
    for (const [key, value] of Object.entries(limits)) {
        if (kept >= 12 || !/^[A-Za-z0-9._:-]{1,64}$/.test(key) || !value || typeof value !== "object")
            continue;
        const used = num(value.used_percentage, 1000) ?? num(value.used_percent, 1000);
        if (used === undefined)
            continue;
        const bucket = { used_percentage: used };
        const minutes = num(value.window_minutes, 525600);
        if (minutes !== undefined)
            bucket.window_minutes = minutes;
        const resets = num(value.resets_at, 4e10);
        if (resets !== undefined)
            bucket.resets_at = resets;
        out[key] = bucket;
        kept += 1;
    }
    return kept ? out : null;
}
function modelNotices(text, sinceMs, nowMs) {
    const out = [];
    for (const line of text.split("\n")) {
        if (!line.includes('"rate_limit"') || !line.includes('"isApiErrorMessage":true'))
            continue;
        let rec;
        try {
            rec = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (rec?.error !== "rate_limit" || rec.isApiErrorMessage !== true || typeof rec.timestamp !== "string")
            continue;
        const at = Date.parse(rec.timestamp);
        if (!Number.isFinite(at) || at < sinceMs || at > nowMs + 5 * 60000 || nowMs - at > MODEL_NOTICE_MAX_MS)
            continue;
        const content = rec.message?.content;
        const words = typeof content === "string" ? content
            : Array.isArray(content) ? content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join(" ") : "";
        const m = LIMIT_NOTICE.exec(words.trim());
        if (!m || NOT_A_MODEL.test(m[1].trim()) || !/^[A-Z]/.test(m[1]))
            continue;
        out.push({ name: m[1].trim(), notice_at: new Date(at).toISOString(), resets: m[2].trim() });
    }
    return out;
}
function mergeModelLimits(previous, notices, nowMs) {
    const byName = new Map();
    for (const n of [...(Array.isArray(previous) ? previous : []), ...notices]) {
        if (!n || typeof n.name !== "string" || typeof n.notice_at !== "string" || typeof n.resets !== "string")
            continue;
        const at = Date.parse(n.notice_at);
        if (!Number.isFinite(at) || nowMs - at > MODEL_NOTICE_MAX_MS)
            continue;
        const key = n.name.toLowerCase();
        const held = byName.get(key);
        if (!held || Date.parse(held.notice_at) < at)
            byName.set(key, { name: n.name, notice_at: n.notice_at, resets: n.resets });
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, MODEL_LIMITS_MAX);
}
function transcriptTail(file) {
    if (typeof file !== "string" || file.length > 4096 || !file.startsWith("/") || !file.endsWith(".jsonl") || file.includes("\0"))
        return "";
    let fd;
    try {
        fd = openSync(file, "r");
        const { size } = fstatSync(fd);
        const length = Math.min(size, TRANSCRIPT_TAIL);
        const buf = Buffer.alloc(length);
        const n = readSync(fd, buf, 0, length, size - length);
        return buf.subarray(0, n).toString("utf8");
    }
    catch {
        return "";
    }
    finally {
        if (fd !== undefined)
            try {
                closeSync(fd);
            }
            catch { }
    }
}
function writeAtomic(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: OWNER_DIR });
    const tmp = `${file}.${process.pid}.pending`;
    writeFileSync(tmp, JSON.stringify(value), { mode: OWNER_ONLY });
    renameSync(tmp, file);
}
function account(changedAt) {
    try {
        const saved = JSON.parse(readFileSync(ACCOUNT_FILE, "utf8"));
        const at = Date.parse(saved?.at);
        if (EMAIL.test(saved?.email ?? "") && Date.now() - at < ACCOUNT_TTL_MS) {
            if (at > changedAt + LOGIN_SETTLE_MS)
                return saved.email;
            log("account-recheck", `cached ${saved.at} predates the login change at ${new Date(changedAt).toISOString()}`);
        }
    }
    catch {
    }
    const bin = (CLAUDE_BIN && CLAUDE_BIN.startsWith("/") ? [CLAUDE_BIN] : ["/opt/homebrew/bin/claude", "/usr/local/bin/claude", join(homedir(), ".local/bin/claude")]).find(existsSync);
    if (!bin) {
        log("no-account", "claude CLI not found");
        return null;
    }
    return new Promise((resolve) => {
        execFile(bin, ["auth", "status", "--json"], { timeout: 5000, maxBuffer: 64 * 1024, encoding: "utf8" }, (err, stdout) => {
            if (err) {
                log("no-account", "claude auth status failed");
                return resolve(null);
            }
            let status;
            try {
                status = JSON.parse(stdout);
            }
            catch {
                log("no-account", "claude auth status was not JSON");
                return resolve(null);
            }
            if (status?.loggedIn !== true || status.apiProvider !== "firstParty" || status.authMethod !== "claude.ai") {
                log("no-account", "not a signed-in claude.ai subscription");
                return resolve(null);
            }
            const email = typeof status.email === "string" ? status.email.trim() : "";
            if (!EMAIL.test(email))
                return resolve(null);
            log("account-resolved", tag(email));
            try {
                writeAtomic(ACCOUNT_FILE, { email, at: new Date().toISOString() });
            }
            catch {
            }
            resolve(email);
        });
    });
}
function prune() {
    if (Math.random() > 1 / 64)
        return;
    try {
        for (const name of readdirSync(STATE_DIR)) {
            const file = join(STATE_DIR, name);
            try {
                if (!name.endsWith(".json") || !SESSION.test(name.slice(0, -5)))
                    continue;
                const stat = lstatSync(file);
                if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > 65536 || Date.now() - stat.mtimeMs <= SESSION_TTL_MS)
                    continue;
                const saved = JSON.parse(readFileSync(file, "utf8"));
                if (EMAIL.test(saved?.email ?? "") && saved.limits && typeof saved.limits === "object" && !Array.isArray(saved.limits) &&
                    Number.isFinite(Date.parse(saved.since)))
                    unlinkSync(file);
            }
            catch {
            }
        }
    }
    catch {
    }
}
const input = readStdin();
if (!input || typeof input !== "object")
    quit();
const session = typeof input.session_id === "string" && SESSION.test(input.session_id) ? input.session_id : null;
const limits = input.rate_limits && typeof input.rate_limits === "object" && !Array.isArray(input.rate_limits)
    ? quotaOnly(input.rate_limits)
    : null;
if (!session || !limits)
    quit();
sessionTag = session.slice(0, 8);
const changedAt = loginChangedAt();
if (Date.now() - changedAt < LOGIN_SETTLE_MS) {
    log("settling", `login changed at ${new Date(changedAt).toISOString()}`);
    quit();
}
const email = await account(changedAt);
if (!email)
    quit();
const stateFile = join(STATE_DIR, `${session}.json`);
let before = null;
try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    if (EMAIL.test(saved?.email ?? "") && saved.limits && typeof saved.limits === "object")
        before = saved;
}
catch {
}
const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
const apiMs = count(input.cost?.total_api_duration_ms);
let baselineAge = Infinity;
try {
    baselineAge = Date.now() - statSync(stateFile).mtimeMs;
}
catch {
}
const keptSince = before && before.email === email && Number.isFinite(Date.parse(before.since)) ? before.since : null;
const since = keptSince ?? new Date().toISOString();
const crossed = !!before && before.email !== email;
const validHeld = (h) => (h && typeof h === "object" && typeof h.bucket === "string" && Number.isFinite(h.resets_at) ? { bucket: h.bucket, resets_at: h.resets_at } : null);
const fp = fingerprint(limits);
let held = crossed ? fingerprint(before.limits) : validHeld(before?.held);
const released = !crossed && !!held && !stillHeld(held, fp);
if (released)
    held = null;
try {
    writeAtomic(stateFile, { email, limits, since, ...(apiMs === null ? {} : { apiMs }), ...(held ? { held } : {}) });
}
catch {
    quit();
}
prune();
if (!before) {
    log("noted", `first seen as ${tag(email)}`);
    quit();
}
const replied = Object.entries(limits).some(([key, value]) => value !== null && JSON.stringify(value) !== JSON.stringify(before.limits[key] ?? null));
if (crossed) {
    log("identity-changed", `${tag(before.email)} -> ${tag(email)}; holding ${held ? `${held.bucket} reset ${held.resets_at}` : "nothing"}`);
    quit();
}
if (held) {
    log("held", `${tag(email)}: still showing ${held.bucket} reset ${held.resets_at} from before the login change`);
    quit();
}
if (released)
    log("released", `${tag(email)}: ${fp ? `${fp.bucket} reset ${fp.resets_at}` : "no reset"}`);
let published = null;
try {
    published = JSON.parse(readFileSync(USAGE_FILE, "utf8"));
}
catch {
}
const nowMs = Date.now();
const heldModels = published?.email === email ? published?.model_limits : null;
const models = mergeModelLimits(heldModels, keptSince ? modelNotices(transcriptTail(input.transcript_path), Date.parse(keptSince), nowMs) : [], nowMs);
const modelsMoved = JSON.stringify(models) !== JSON.stringify(mergeModelLimits(heldModels, [], nowMs));
const withModels = (value) => (models.length ? { ...value, model_limits: models } : value);
if (modelsMoved && !replied) {
    try {
        if (published?.email === email && published.rate_limits && typeof published.observedAt === "string")
            writeAtomic(USAGE_FILE, withModels({ email, rate_limits: published.rate_limits, observedAt: published.observedAt }));
        else
            writeAtomic(USAGE_FILE, withModels({ email, rate_limits: limits, observedAt: new Date().toISOString() }));
        log("published-model-limits", `${tag(email)}: ${models.length}`);
    }
    catch {
    }
    quit();
}
if (!replied) {
    const beforeMs = count(before.apiMs);
    if (apiMs === null || beforeMs === null || apiMs <= beforeMs)
        quit();
    if (baselineAge >= REFRESH_MS) {
        log("rebaseline", "the last frame is over 30 minutes old: this one dates no reply");
        quit();
    }
    const saved = published;
    const moved = saved?.email !== email;
    const age = Date.now() - Date.parse(saved?.observedAt);
    const predates = changedAt > 0 && Date.parse(saved?.observedAt) <= changedAt;
    try {
        if (moved || predates || (JSON.stringify(saved?.rate_limits) === JSON.stringify(limits) && age >= REFRESH_MS)) {
            writeAtomic(USAGE_FILE, withModels({ email, rate_limits: limits, observedAt: new Date().toISOString() }));
            log(moved ? "published-account" : predates ? "published-after-login-change" : "refreshed", `${tag(email)}${fp ? ` ${fp.bucket} reset ${fp.resets_at}` : ""}`);
        }
        else
            log("unchanged", JSON.stringify(saved?.rate_limits) === JSON.stringify(limits) ? "published under 30 minutes ago" : "this session holds other figures than the published ones");
    }
    catch {
    }
    quit();
}
try {
    const current = JSON.stringify({ email, rate_limits: limits });
    const existing = published ? JSON.stringify({ email: published.email, rate_limits: published.rate_limits }) : null;
    if (existing !== current || modelsMoved) {
        writeAtomic(USAGE_FILE, withModels({ email, rate_limits: limits, observedAt: new Date().toISOString() }));
        log("published", `${tag(email)}${fp ? ` ${fp.bucket} reset ${fp.resets_at}` : ""}`);
    }
}
catch {
}
quit();
