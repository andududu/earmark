import { readFileSync, statSync } from "node:fs";
import type { DB } from "./db.js";
import { buildSystemPrompt, buildUserPrompt, eligibility, guardCleanup, loadGlossary, PROMPT_REV, type Edit } from "./dictation-clean.js";
import type { DictationCleaner } from "./owner-dictation.js";
export const CLEANER_ABORT_MS = 4000;
export const CLEANER_MAX_SEGMENTS = 8;
export const CLEANER_MAX_CHARS = 2000;
export const BREAKER_FAILURES = 3;
export const BREAKER_OPEN_MS = 60000;
export interface CleanerConfig {
    url: string;
    secretPath: string;
    abortMs: number;
}
export type CleanOutcome = "ok" | "timeout" | "error" | "busy" | "breaker_open" | "too_large";
export interface CleanReport {
    outcome: CleanOutcome;
    ms: number;
    model: string | null;
    detail?: string;
}
export interface CleanCtx {
    system: string;
    wrap?: (segment: string) => string;
    report?: (r: CleanReport) => void;
    signal?: AbortSignal;
}
export type Cleaner = (segments: string[], ctx: CleanCtx) => Promise<string[] | null>;
export interface BreakerState {
    open: boolean;
    failures: number;
    openUntil: number | null;
}
export function dictationCleanerConfig(raw: unknown): CleanerConfig | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.url !== "string" || typeof r.secretPath !== "string" || !r.secretPath.startsWith("/"))
        return null;
    let url: URL;
    try {
        url = new URL(r.url);
    }
    catch {
        return null;
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
        return null;
    const abortMs = r.abortMs === undefined ? CLEANER_ABORT_MS : r.abortMs;
    if (!Number.isSafeInteger(abortMs) || (abortMs as number) < 200 || (abortMs as number) > 10000)
        return null;
    const base = url.toString().replace(/\/+$/, "");
    return { url: base, secretPath: r.secretPath, abortMs: abortMs as number };
}
export function readCleanerSecret(path: string): string | null {
    try {
        if ((statSync(path).mode & 0o077) !== 0)
            return null;
        const secret = readFileSync(path, "utf8").trim();
        return secret.length >= 32 && !/\s/.test(secret) ? secret : null;
    }
    catch {
        return null;
    }
}
export interface CleanerDeps {
    fetch?: typeof fetch;
    now?: () => number;
    secret?: () => string | null;
}
export function createHttpCleaner(config: CleanerConfig, deps: CleanerDeps = {}): {
    clean: Cleaner;
    state(): BreakerState;
} {
    const call = deps.fetch ?? globalThis.fetch;
    const now = deps.now ?? Date.now;
    const secret = deps.secret ?? (() => readCleanerSecret(config.secretPath));
    let failures = 0;
    let openUntil: number | null = null;
    let trialInFlight = false;
    const state = (): BreakerState => ({ open: openUntil !== null && now() < openUntil, failures, openUntil });
    const clean: Cleaner = async (segments, ctx) => {
        const started = now();
        let model: string | null = null;
        const done = (outcome: CleanOutcome, value: string[] | null, detail?: string) => {
            try {
                ctx.report?.({ outcome, ms: Math.max(0, now() - started), model, ...(detail ? { detail } : {}) });
            }
            catch { }
            return value;
        };
        if (segments.length === 0)
            return done("ok", []);
        if (ctx.signal?.aborted)
            return done("timeout", null);
        if (segments.length > CLEANER_MAX_SEGMENTS || segments.some(s => typeof s !== "string" || s.length === 0 || s.length > CLEANER_MAX_CHARS)) {
            return done("too_large", null);
        }
        let trial = false;
        if (openUntil !== null) {
            if (now() < openUntil || trialInFlight)
                return done("breaker_open", null);
            trial = true;
            trialInFlight = true;
        }
        const fail = (outcome: CleanOutcome, detail?: string) => {
            failures += 1;
            if (trial || failures >= BREAKER_FAILURES)
                openUntil = now() + BREAKER_OPEN_MS;
            return done(outcome, null, detail);
        };
        try {
            const key = secret();
            if (!key)
                return fail("error", "no secret");
            const wrap = ctx.wrap ?? ((s: string) => s);
            let res: Response;
            try {
                res = await call(`${config.url}/v1/clean`, {
                    method: "POST",
                    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
                    body: JSON.stringify({ system: ctx.system, passages: segments.map(wrap) }),
                    signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(config.abortMs)]) : AbortSignal.timeout(config.abortMs),
                    redirect: "error",
                });
            }
            catch (e) {
                const name = (e as {
                    name?: string;
                } | null)?.name;
                if (name === "TimeoutError" || name === "AbortError")
                    return fail("timeout");
                const code = (e as {
                    cause?: {
                        code?: unknown;
                    };
                } | null)?.cause?.code;
                return fail("error", typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : "no connection");
            }
            if (res.status === 429) {
                await res.body?.cancel().catch(() => { });
                return fail("busy");
            }
            let body: unknown;
            try {
                body = await res.json();
            }
            catch (e) {
                const name = (e as {
                    name?: string;
                } | null)?.name;
                return name === "TimeoutError" || name === "AbortError" ? fail("timeout") : fail("error", `HTTP ${res.status}, not JSON`);
            }
            const b = body as {
                outputs?: unknown;
                model?: unknown;
            } | null;
            if (b && typeof b.model === "string" && b.model.length <= 120)
                model = b.model;
            if (!res.ok || !b || !Array.isArray(b.outputs) || b.outputs.length !== segments.length
                || !b.outputs.every(o => typeof o === "string" && o.length <= CLEANER_MAX_CHARS * 2)) {
                return fail("error", res.ok ? "bad reply" : `HTTP ${res.status}`);
            }
            failures = 0;
            openUntil = null;
            return done("ok", (b.outputs as string[]).map(o => o.trim()));
        }
        finally {
            if (trial)
                trialInFlight = false;
        }
    };
    return { clean, state };
}
export interface AdapterDeps {
    cleanerConfig: () => unknown;
    protectedNames?: () => string[];
    now?: () => number;
    log?: (line: string) => void;
    client?: (config: CleanerConfig) => {
        clean: Cleaner;
    };
}
export function registeredNames(db: DB, now: () => number = Date.now): () => string[] {
    let at = -Infinity, names: string[] = [];
    return () => {
        if (now() - at < 60000)
            return names;
        try {
            names = (db.prepare(`SELECT DISTINCT display_name n FROM ledger_agents
        WHERE display_name IS NOT NULL AND TRIM(display_name) != '' ORDER BY display_name LIMIT 2000`).all() as Array<{
                n: string;
            }>)
                .map(r => r.n.trim()).filter(n => n.length <= 40);
        }
        catch { }
        at = now();
        return names;
    };
}
export function createDictationCleaner(deps: AdapterDeps): DictationCleaner {
    const now = deps.now ?? Date.now;
    const make = deps.client ?? ((c: CleanerConfig) => createHttpCleaner(c, { now }));
    let key = "", client: {
        clean: Cleaner;
    } | null = null;
    return async (segments, ctx) => {
        const config = dictationCleanerConfig(deps.cleanerConfig());
        if (!config)
            return null;
        const k = JSON.stringify(config);
        if (!client || k !== key) {
            client = make(config);
            key = k;
        }
        let names: string[] = [];
        try {
            names = deps.protectedNames?.() ?? [];
        }
        catch {
            names = [];
        }
        const g = loadGlossary(ctx.config.glossaryPath, now(), { protectedNames: names });
        ctx.meta.prompt_rev = PROMPT_REV;
        ctx.meta.glossary_rev = g.version;
        const result = segments.slice();
        const todo = segments.map((s, i) => i).filter(i => eligibility(segments[i]).ok);
        const edits: Edit[] = [];
        const system = buildSystemPrompt(g);
        for (let at = 0; at < todo.length; at += CLEANER_MAX_SEGMENTS) {
            const batch = todo.slice(at, at + CLEANER_MAX_SEGMENTS);
            const out = await client.clean(batch.map(i => segments[i]), {
                system, wrap: buildUserPrompt, signal: ctx.signal,
                report: r => {
                    if (r.model)
                        ctx.meta.model = r.model;
                    if (r.outcome !== "ok")
                        deps.log?.(`dictation cleaner: ${ctx.kind} not cleaned, ${r.outcome}${r.detail ? ` (${r.detail})` : ""} after ${r.ms} ms`);
                },
            });
            if (!out)
                return null;
            batch.forEach((i, j) => {
                const verdict = guardCleanup(segments[i], out[j], g);
                if (!verdict.ok)
                    deps.log?.(`dictation cleaner: ${ctx.kind} kept as heard, the check refused the cleaned text (${verdict.reason})`);
                if (verdict.ok && !verdict.unchanged) {
                    result[i] = verdict.text;
                    edits.push(...verdict.edits);
                }
            });
        }
        ctx.meta.edits = edits.slice(0, 50);
        return result;
    };
}
