import { readResidentBinding } from "../scripts/resident-state.mjs";
import { signInFacts, SIGN_IN_CHECK_MS, type SignInFacts } from "./sign-in-facts.js";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "./db.js";
import { codexLoginFacts } from "./login-facts.js";

import { accountName, deviceStatuses } from "./subscription-usage.js";
import { residentBinding } from "./autonomy-supervisor.js";
import { residentSessionBound } from "./autonomy-source-grants.js";
import { ignoredSession } from "./ignore.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
export type SlotProvider = "claude" | "codex";
export type Credential = "present" | "absent" | "unknown" | "pending" | "expired";
export type Identity = "registered" | "unregistered" | "none" | "unknown";
export interface SlotReading {
    provider: SlotProvider;
    slot: string;
    active: boolean;
    credential: Credential;
    expires_at?: string | null;
    expiry_checked_at?: string | null;
    identity: Identity;
    account_label: string | null;
    declared_label: string | null;
}
export interface SlotFs {
    read(file: string): string | undefined;
    list(dir: string): string[];
    isDir(p: string): boolean;
    exists(p: string): boolean;
    mtime?(p: string): number | null;
}
export const realSlotFs: SlotFs = {
    read(file) {
        try {
            const st = fs.statSync(file);
            return st.isFile() && st.size < 4 * 1024 * 1024 ? fs.readFileSync(file, "utf8") : undefined;
        }
        catch {
            return undefined;
        }
    },
    list(dir) { try {
        return fs.readdirSync(dir);
    }
    catch {
        return [];
    } },
    isDir(p) { try {
        return fs.statSync(p).isDirectory();
    }
    catch {
        return false;
    } },
    exists(p) { return fs.existsSync(p); },
    mtime(p) { try {
        return fs.statSync(p).mtimeMs;
    }
    catch {
        return null;
    } },
};
export type SlotExec = (file: string, args: string[]) => Promise<{
    code: number;
}>;
const realSlotExec: SlotExec = (file, args) => new Promise(resolve => {
    execFile(file, args, { timeout: 5000, maxBuffer: 64 * 1024 }, (error) => {
        const code = error ? (typeof (error as any).code === "number" ? (error as any).code : -1) : 0;
        resolve({ code });
    });
});
const CLAUDE_DIR = /^\.claude(-[A-Za-z0-9._-]{1,40})?$/;
const CODEX_DIR = /^\.codex(-[A-Za-z0-9._-]{1,40})?$/;
const sameDir = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const sameAlias = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
export const unregisteredLabel = (alias: string) => `unregistered #${createHash("sha256").update(alias.trim().toLowerCase()).digest("hex").slice(0, 6)}`;
const tilde = (p: string, home: string) => {
    const r = path.resolve(p), h = path.resolve(home);
    return r === h ? "~" : r.startsWith(h + path.sep) ? `~/${r.slice(h.length + 1)}` : r;
};
function claudeEmail(text: string | undefined): string | null {
    try {
        const v = JSON.parse(text ?? "")?.oauthAccount?.emailAddress;
        return typeof v === "string" && v.trim() ? v.trim() : null;
    }
    catch {
        return null;
    }
}

export interface DiscoverOptions {
    home?: string;
    now?: number;
    
    platform?: NodeJS.Platform;
    user?: string;
    fs?: SlotFs;
    exec?: SlotExec;
    codexIdentity: boolean;
}
export async function discoverSlots(opts: DiscoverOptions): Promise<SlotReading[]> {
    const home = opts.home ?? os.homedir();
    const f = opts.fs ?? realSlotFs;
    const exec = opts.exec ?? realSlotExec;
    const platform = opts.platform ?? process.platform;
    const user = opts.user ?? os.userInfo().username;
    const cfg={claudeActiveDir:path.resolve(process.env.CLAUDE_CONFIG_DIR??path.join(home,'.claude')),codexActiveHome:path.resolve(process.env.CODEX_HOME??path.join(home,'.codex'))};
    
    const name=(_provider:SlotProvider,alias:string|null):{identity:Identity;account_label:string|null}=>alias?{identity:'unregistered',account_label:unregisteredLabel(alias)}:{identity:'none',account_label:null};
    
    const dirs = (provider: SlotProvider): string[] => {
        const found = new Map<string, string>();
        const add = (p: string | undefined) => { if (p)
            found.set(path.resolve(p), path.resolve(p)); };
        for (const entry of f.list(home))
            if ((provider === "claude" ? CLAUDE_DIR : CODEX_DIR).test(entry) && f.isDir(path.join(home, entry)))
                add(path.join(home, entry));
        
        add(provider === "claude" ? cfg.claudeActiveDir : cfg.codexActiveHome);
        return [...found.values()].filter(d => f.isDir(d)).sort();
    };
    const now = opts.now ?? Date.now();
    let observed: any = {};
    try {
        observed = JSON.parse(f.read(path.join(home, ".earmark", "subs-switch", "state.json")) ?? "{}").providers ?? {};
    }
    catch { }
    const cached = (provider: SlotProvider, location: string): (SignInFacts & {
        expiry_checked_at: string;
    }) | null => {
        const providerState = observed?.[provider];
        for (const value of Object.values(providerState?.signIns ?? {}) as any[]) {
            if (!value || value.location !== location || !Number.isFinite(value.checkedAt) || value.checkedAt > now || now - value.checkedAt > 2 * SIGN_IN_CHECK_MS || value.checkedAt < (providerState.lastSwitchAt ?? 0))
                continue;
            const file = location.startsWith("parked:") ? path.join(home, ".earmark", "subs-switch", "parked", `${provider}-${location.slice(7)}.json`)
                : path.join(location, provider === "claude" ? ".credentials.json" : "auth.json");
            if (f.mtime && value.fileMtime !== undefined && f.mtime(file) !== value.fileMtime)
                continue;
            if (!["present", "absent", "pending", "expired", "unknown"].includes(value.credential))
                continue;
            const expiry = typeof value.expires_at === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value.expires_at) && Number.isFinite(Date.parse(value.expires_at)) ? new Date(value.expires_at).toISOString() : null;
            return { credential: value.credential === "present" && expiry && Date.parse(expiry) <= now ? "expired" : value.credential,
                expires_at: expiry, expiry_checked_at: new Date(value.checkedAt).toISOString() };
        }
        return null;
    };
    const out: SlotReading[] = [];
    for (const dir of dirs("claude")) {
        const file = f.exists(path.join(dir, ".credentials.json"));
        let keychain: Credential = "unknown";
        if (platform === "darwin") {
            const r = await exec("/usr/bin/security", ["find-generic-password", "-a", user, "-s", claudeKeychainService(dir, home)]).catch(() => ({ code: -1 }));
            keychain = r.code === 0 ? "present" : r.code === 44 ? "absent" : "unknown";
        }
        else
            keychain = "absent";
        const facts = cached("claude", dir);
        const credential: Credential = !file && keychain === "absent" ? "absent" : facts?.credential ?? "unknown";
        out.push({ provider: "claude", slot: tilde(dir, home), active: sameDir(dir, cfg.claudeActiveDir), credential,
            expires_at: facts?.expires_at ?? null, expiry_checked_at: facts?.expiry_checked_at ?? null,
            ...name("claude", claudeEmail(f.read(claudeProfilePath(dir, home)))), declared_label: null });
    }
    for (const dir of dirs("codex")) {
        const auth = path.join(dir, "auth.json");
        const present = f.exists(auth);
        let id: {
            identity: Identity;
            account_label: string | null;
        } = { identity: present ? "unknown" : "none", account_label: null };
        let state: SignInFacts = (present ? cached("codex", dir) : null) ?? { credential: present ? "unknown" : "absent", expires_at: null };
        if (present && opts.codexIdentity) {
            const text = f.read(auth);
            state = signInFacts("codex", text, now);
            const facts = codexLoginFacts(text);
            id = facts ? name("codex", facts.email) : { identity: "unknown", account_label: null };
        }
        out.push({ provider: "codex", slot: tilde(dir, home), active: sameDir(dir, cfg.codexActiveHome), credential: state.credential, expires_at: state.expires_at,
            expiry_checked_at: present && opts.codexIdentity ? new Date(now).toISOString() : cached("codex", dir)?.expiry_checked_at ?? null,
            ...id, declared_label: null });
    }
    
    return out;
}
const SLOT = /^(~(\/[A-Za-z0-9._-]{1,80}){0,4}|\/[A-Za-z0-9._\/-]{1,200})$/;
const CREDENTIALS = new Set(["present", "absent", "unknown", "pending", "expired"]);
const IDENTITIES = new Set(["registered", "unregistered", "none", "unknown"]);
export const SLOT_STALE_MS = 26 * 3600000;
export function initAccountSlots(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS account_slots (
    machine TEXT NOT NULL, provider TEXT NOT NULL, slot TEXT NOT NULL,
    active INTEGER NOT NULL, credential TEXT NOT NULL, identity TEXT NOT NULL,
    account_label TEXT, declared_label TEXT, observed_at TEXT NOT NULL,
    PRIMARY KEY (machine, provider, slot))`);
    const columns = new Set((db.prepare("PRAGMA table_info(account_slots)").all() as {
        name: string;
    }[]).map(c => c.name));
    for (const column of ["expires_at", "expiry_checked_at"])
        if (!columns.has(column))
            db.exec(`ALTER TABLE account_slots ADD COLUMN ${column} TEXT`);
}
export function normalizeSlot(raw: unknown): SlotReading | null {
    if (!raw || typeof raw !== "object")
        return null;
    const r = raw as Record<string, unknown>;
    if (r.provider !== "claude" && r.provider !== "codex")
        return null;
    if (typeof r.slot !== "string" || !SLOT.test(r.slot) || r.slot.split("/").some(part => part === "." || part === ".."))
        return null;
    if (typeof r.credential !== "string" || !CREDENTIALS.has(r.credential))
        return null;
    if (typeof r.identity !== "string" || !IDENTITIES.has(r.identity))
        return null;
    const dates: {
        expires_at?: string | null;
        expiry_checked_at?: string | null;
    } = {};
    for (const key of ["expires_at", "expiry_checked_at"] as const) {
        if (r[key] === undefined)
            continue;
        if (r[key] === null)
            dates[key] = null;
        else if (typeof r[key] === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r[key] as string) && Number.isFinite(Date.parse(r[key] as string)))
            dates[key] = new Date(r[key] as string).toISOString();
        else
            return null;
    }
    const label = accountName(r.account_label), declaredLabel = accountName(r.declared_label);
    const identity = (r.identity === "registered" || r.identity === "unregistered") && !label ? "unknown" : r.identity as Identity;
    return { provider: r.provider, slot: r.slot, active: r.active === true, credential: r.credential as Credential,
        identity, account_label: identity === "registered" || identity === "unregistered" ? label : null, declared_label: null, ...dates };
}
export function acceptSlotReport(db: DB, machine: string, raw: unknown, now = Date.now()): {
    accepted: number;
    rejected: number;
} {
    initAccountSlots(db);
    const list = Array.isArray(raw) ? raw.slice(0, 64) : [];
    const slots = list.map(normalizeSlot);
    const good = slots.filter((s): s is SlotReading => s !== null);
    const at = new Date(now).toISOString();
    db.transaction(() => {
        db.prepare("DELETE FROM account_slots WHERE machine=?").run(machine);
        const insert = db.prepare(`INSERT OR REPLACE INTO account_slots(machine,provider,slot,active,credential,identity,account_label,declared_label,observed_at,expires_at,expiry_checked_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
        for (const s of good)
            insert.run(machine, s.provider, s.slot, s.active ? 1 : 0, s.credential, s.identity, s.account_label, s.declared_label, at, s.expires_at ?? null, s.expiry_checked_at ?? null);
    })();
    return { accepted: good.length, rejected: slots.length - good.length };
}
export interface MachineSlots {
    machine: string;
    observed_at: string | null;
    stale: boolean;
    redacted: boolean;
    slots: SlotReading[];
    hub: Array<{
        provider: string;
        agent_label: string | null;
        auth_mode: string;
        seen_at: string | null;
    }>;
}
export function accountSlotsView(db: DB, opts: {
    full: (machine: string) => boolean;
}, now = Date.now()): MachineSlots[] {
    initAccountSlots(db);
    const rows = db.prepare("SELECT * FROM account_slots ORDER BY machine COLLATE NOCASE, provider, slot").all() as Array<Record<string, any>>;
    let statuses: ReturnType<typeof deviceStatuses> = [];
    try {
        statuses = deviceStatuses(db, now);
    }
    catch {
        statuses = [];
    }
    const machines = new Map<string, MachineSlots>();
    const entry = (m: string) => {
        let e = machines.get(m.toLowerCase());
        if (!e) {
            e = { machine: m, observed_at: null, stale: true, redacted: !opts.full(m), slots: [], hub: [] };
            machines.set(m.toLowerCase(), e);
        }
        return e;
    };
    for (const r of rows) {
        const e = entry(r.machine);
        if (!e.observed_at || r.observed_at > e.observed_at)
            e.observed_at = r.observed_at;
        e.slots.push({ provider: r.provider, slot: r.slot, active: r.active === 1, credential: r.credential === "present" && r.expires_at && Date.parse(r.expires_at) <= now ? "expired" : r.credential, identity: r.identity,
            expires_at: r.expires_at ?? null, expiry_checked_at: r.expiry_checked_at ?? null,
            account_label: e.redacted ? null : r.account_label, declared_label: null });
    }
    for (const d of statuses) {
        if (d.provider !== "claude" && d.provider !== "codex")
            continue;
        const e = entry(d.machine);
        e.hub.push({ provider: d.provider, agent_label: e.redacted ? null : d.account.agent_label ?? null, auth_mode: d.account.auth_mode,
            seen_at: d.account.identity_observed_at ?? null });
    }
    for (const e of machines.values())
        e.stale = !e.observed_at || now - Date.parse(e.observed_at) > SLOT_STALE_MS;
    return [...machines.values()];
}
export function mountAccountSlots(app: Hono, db: DB, authMachine: (c: any) => {
    ok: boolean;
    machine: string | null;
}): void {
    initAccountSlots(db);
    app.post("/api/v1/ledger/account-slots/report", bodyLimit({ maxSize: 64 * 1024, onError: c => c.json({ error: "account-slots: report too large" }, 413) }), async (c) => {
        const a = authMachine(c);
        if (!a.ok || !a.machine)
            return c.json({ error: "account-slots: machine token required" }, 401);
        let body: any;
        try {
            body = await c.req.json();
        }
        catch {
            return c.json({ error: "account-slots: JSON body required" }, 400);
        }
        if (!Array.isArray(body?.slots))
            return c.json({ error: "account-slots: slots[] required" }, 400);
        const result = acceptSlotReport(db, a.machine, body.slots);
        console.log(`earmark account-slots: ${a.machine} reported ${result.accepted} slot(s)${result.rejected ? `, ${result.rejected} refused` : ""}`);
        return c.json({ machine: a.machine, ...result });
    });
    app.get("/api/v1/ledger/account-slots", c => {
        const a = authMachine(c);
        if (!a.ok)
            return c.json({ error: "account-slots: machine token or owner sign-in required" }, 401);
        let all = !a.machine;
        if (a.machine && c.req.header("x-earmark-resident-session")) {
            const hasProfile = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get();
            const profile = hasProfile ? db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined : undefined;
            all = !!profile && !!residentBinding(db)?.handle
                && residentSessionBound(db, a.machine, c.req.header("x-earmark-resident-session"), (m, s) => ignoredSession(db, m, s)).ok
                && residentSecretAllows(db, profile, c.req.header(RESIDENT_SECRET_HEADER), true);
        }
        const machines = accountSlotsView(db, { full: m => all || m.toLowerCase() === a.machine!.toLowerCase() });
        return c.json({ now: new Date().toISOString(), scope: all ? "all" : "machine", machines });
    });
}
const age = (iso: string | null, now: number) => {
    if (!iso)
        return "never";
    const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
    return m < 120 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const who = (s: SlotReading, redacted: boolean) => redacted ? "(withheld)" : s.identity === "none" ? "no account" : s.identity === "unknown" ? "account not read" : s.account_label ?? "account not read";
export function slotDisagreements(m: MachineSlots, probe?: SlotReading[]): string[] {
    const out: string[] = [];
    if (m.redacted)
        return out;
    for (const s of m.slots) {
        if (s.declared_label && s.identity === "registered" && s.account_label && s.account_label !== s.declared_label)
            out.push(`${s.provider} ${s.slot} is registered for ${s.declared_label} but holds ${s.account_label}`);
        if (s.declared_label && s.identity === "none" && !s.active)
            out.push(`${s.provider} ${s.slot} is registered for ${s.declared_label} but holds no account`);
    }
    for (const h of m.hub) {
        const active = m.slots.find(s => s.provider === h.provider && s.active);
        if (active && h.agent_label && active.account_label && active.identity === "registered" && h.agent_label !== active.account_label)
            out.push(`${h.provider}: the hub last saw the agents on ${h.agent_label}, the active slot ${active.slot} holds ${active.account_label}`);
    }
    if (probe) {
        const key = (s: SlotReading) => `${s.provider}|${s.slot}`;
        const hub = new Map(m.slots.map(s => [key(s), s]));
        for (const p of probe) {
            const h = hub.get(key(p));
            if (!h) {
                out.push(`probe: ${p.provider} ${p.slot} is not in the hub's list yet`);
                continue;
            }
            const pw = who(p, false), hw = who(h, false);
            if (pw !== hw)
                out.push(`probe: ${p.provider} ${p.slot} holds ${pw}; the hub had ${hw}`);
            if (p.credential !== h.credential)
                out.push(`probe: ${p.provider} ${p.slot} sign-in ${p.credential}; the hub had ${h.credential}`);
            hub.delete(key(p));
        }
        for (const h of hub.values())
            out.push(`probe: ${h.provider} ${h.slot} is in the hub's list but not on this device now`);
    }
    return out;
}
export function formatAccountSlots(machines: MachineSlots[], opts: {
    now?: number;
    probe?: {
        machine: string;
        slots: SlotReading[];
    };
} = {}): string {
    const now = opts.now ?? Date.now();
    const lines: string[] = [];
    for (const m of machines) {
        lines.push(`${m.machine}  (slots reported ${age(m.observed_at, now)}${m.stale ? ", STALE" : ""}${m.redacted ? ", labels withheld" : ""})`);
        for (const provider of ["claude", "codex"] as const) {
            const slots = m.slots.filter(s => s.provider === provider);
            const h = m.hub.find(x => x.provider === provider);
            if (!slots.length && !h)
                continue;
            lines.push(`  ${provider}${h ? `  hub: agents on ${m.redacted ? "(withheld)" : h.agent_label ?? "unnamed account"} (${h.auth_mode}, seen ${age(h.seen_at, now)})` : ""}`);
            for (const s of slots)
                lines.push(`    ${s.active ? "*" : " "} ${s.slot.padEnd(28)} ${who(s, m.redacted).padEnd(26)} sign-in ${s.credential} (expiry ${s.expires_at ?? "unknown"})${s.declared_label && !m.redacted ? `  [registered: ${s.declared_label}]` : ""}`);
        }
        const probe = opts.probe && opts.probe.machine.toLowerCase() === m.machine.toLowerCase() ? opts.probe.slots : undefined;
        for (const d of slotDisagreements(m, probe))
            lines.push(`  ! ${d}`);
    }
    if (!machines.length)
        lines.push("No device has reported its slots yet.");
    lines.push("* = the slot this device's agents run from");
    return lines.join("\n");
}
const SLOT_PASS_MS = 3600000;
let lastPass = 0;
export async function runAccountSlotPass(hubUrl: string, token: string, opts: {
    
    codexIdentity: boolean;
    force?: boolean;
}): Promise<{
    ok: boolean;
    count: number;
    why?: string;
}> {
    if (!opts.force && Date.now() - lastPass < SLOT_PASS_MS)
        return { ok: true, count: 0, why: "not due" };
    lastPass = Date.now();
    try {
        const slots = await discoverSlots({ codexIdentity: opts.codexIdentity });
        const res = await fetch(`${hubUrl.replace(/\/$/, "")}/api/v1/ledger/account-slots/report`, { method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ slots }), signal: AbortSignal.timeout(15000) });
        if (!res.ok) {
            console.log(`earmark account-slots: report failed: HTTP ${res.status}`);
            return { ok: false, count: slots.length, why: `HTTP ${res.status}` };
        }
        console.log(`earmark account-slots: reported ${slots.length} slot(s)`);
        return { ok: true, count: slots.length };
    }
    catch (e) {
        console.log(`earmark account-slots: report failed: ${(e as Error).name}`);
        return { ok: false, count: 0, why: (e as Error).name };
    }
}
export function residentHeaders(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Record<string, string> {
    try {
        const state = readResidentBinding(cwd);
        if (!env.TMUX_PANE || state.pane_id !== env.TMUX_PANE)
            return {};
        const session = env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID;
        if (!session || state.session_uuid !== session)
            return {};
        return { "x-earmark-resident-session": session, ...(typeof state.secret === "string" ? { [RESIDENT_SECRET_HEADER]: state.secret } : {}) };
    }
    catch {
        return {};
    }
}
export async function accountsCommand(args: string[], opts: {
    hubUrl: string;
    token: string;
    machine: string;
    
}): Promise<number> {
    const base = opts.hubUrl.replace(/\/$/, "");
    const headers = { authorization: `Bearer ${opts.token}`, ...residentHeaders() };
    const probe = args.includes("--probe") ? await discoverSlots({ codexIdentity: true }) : undefined;
    const res = await fetch(`${base}/api/v1/ledger/account-slots`, { headers, signal: AbortSignal.timeout(15000) });
    const body = await res.json().catch(() => null) as any;
    if (!res.ok || !Array.isArray(body?.machines)) {
        console.error(`earmark accounts: the hub answered HTTP ${res.status}`);
        return 1;
    }
    if (probe) {
        const sent = await fetch(`${base}/api/v1/ledger/account-slots/report`, { method: "POST", headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ slots: probe }), signal: AbortSignal.timeout(15000) }).catch(() => null);
        console.error(sent?.ok ? `earmark accounts: probe of ${opts.machine} reported to the hub (${probe.length} slots)`
            : `earmark accounts: the probe could not be reported to the hub (${sent ? `HTTP ${sent.status}` : "no answer"})`);
    }
    const probed = probe ? { machine: opts.machine, slots: probe } : undefined;
    if (args.includes("--json")) {
        console.log(JSON.stringify({ ...body, ...(probed ? { probe: probed } : {}) }, null, 2));
        return 0;
    }
    console.log(formatAccountSlots(body.machines, { probe: probed }));
    return 0;
}

// Read-only native profile metadata.
function claudeProfilePath(dir:string,home:string){return path.resolve(dir)===path.join(home,'.claude')?path.join(home,'.claude.json'):path.join(dir,'.claude.json');}
function claudeKeychainService(dir:string,home:string){return path.resolve(dir)===path.join(home,'.claude')?'Claude Code-credentials':`Claude Code-credentials-${createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0,8)}`;}
