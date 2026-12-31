import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMeta, UsageEvent } from "../types.js";
const OPENCODE_DB = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
const PROMPT_MAX = 1200;
export function collectOpencode(dbPath: string = OPENCODE_DB): {
    events: UsageEvent[];
    sessions: SessionMeta[];
} {
    const events: UsageEvent[] = [];
    const sessions: SessionMeta[] = [];
    if (!fs.existsSync(dbPath))
        return { events, sessions };
    let db: Database.Database | null = null;
    try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
        const cols = new Set((db.prepare("PRAGMA table_info(session)").all() as Array<{
            name: string;
        }>).map((c) => c.name));
        const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name: string;
        }>).map((t) => t.name));
        const col = (name: string) => (cols.has(name) ? `s.${name}` : `NULL ${name}`);
        const withProject = tables.has("project") && cols.has("project_id");
        const rows = db
            .prepare(`SELECT s.id, ${col("directory")}, ${col("title")}, ${col("model")}, ${col("cost")},
                ${col("tokens_input")}, ${col("tokens_output")}, ${col("tokens_reasoning")},
                ${col("tokens_cache_read")}, ${col("tokens_cache_write")},
                ${col("time_created")}, ${col("time_updated")},
                ${withProject ? "p.vcs, p.worktree" : "NULL vcs, NULL worktree"}
         FROM session s ${withProject ? "LEFT JOIN project p ON p.id = s.project_id" : ""}
         ${cols.has("parent_id") ? "WHERE s.parent_id IS NULL" : ""}`)
            .all() as Array<Record<string, any>>;
        const aggregatesMissing = !cols.has("model") || !cols.has("tokens_input");
        const aggStmt = aggregatesMissing && tables.has("message")
            ? db.prepare(`SELECT json_extract(data,'$.modelID') model_id,
                    SUM(COALESCE(json_extract(data,'$.tokens.input'),0)) ti,
                    SUM(COALESCE(json_extract(data,'$.tokens.output'),0)) tout,
                    SUM(COALESCE(json_extract(data,'$.tokens.reasoning'),0)) tr,
                    SUM(COALESCE(json_extract(data,'$.tokens.cache.read'),0)) cr,
                    SUM(COALESCE(json_extract(data,'$.tokens.cache.write'),0)) cw,
                    SUM(COALESCE(json_extract(data,'$.cost'),0)) cost,
                    MAX(time_created) last
             FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'
             GROUP BY 1 ORDER BY last DESC`)
            : null;
        const modelStmt = tables.has("message")
            ? db.prepare(`SELECT json_extract(data,'$.modelID') model_id FROM message
           WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant' AND json_extract(data,'$.modelID') IS NOT NULL
           ORDER BY time_created DESC LIMIT 1`)
            : null;
        for (const r of rows) {
            if (parseModel(r.model) === "unknown" && modelStmt) {
                const m = modelStmt.get(r.id) as {
                    model_id: string;
                } | undefined;
                if (m?.model_id)
                    r.model = JSON.stringify({ id: m.model_id });
            }
        }
        if (aggStmt) {
            for (const r of rows) {
                const groups = aggStmt.all(r.id) as Array<Record<string, any>>;
                if (!groups.length)
                    continue;
                r.model = groups[0].model_id ? JSON.stringify({ id: groups[0].model_id }) : null;
                r.tokens_input = groups.reduce((a, g) => a + g.ti, 0);
                r.tokens_output = groups.reduce((a, g) => a + g.tout, 0);
                r.tokens_reasoning = groups.reduce((a, g) => a + g.tr, 0);
                r.tokens_cache_read = groups.reduce((a, g) => a + g.cr, 0);
                r.tokens_cache_write = groups.reduce((a, g) => a + g.cw, 0);
                r.cost = groups.reduce((a, g) => a + g.cost, 0);
            }
        }
        const promptsStmt = !tables.has("message") || !tables.has("part") ? null : db.prepare(`SELECT m.time_created ts, pa.data FROM message m
       JOIN part pa ON pa.message_id = m.id
       WHERE m.session_id = ? AND json_extract(m.data,'$.role') = 'user'
         AND json_extract(pa.data,'$.type') = 'text'
       ORDER BY m.time_created, pa.time_created LIMIT 30`);
        for (const r of rows) {
            const total = (r.tokens_input ?? 0) + (r.tokens_output ?? 0) + (r.tokens_cache_read ?? 0) + (r.tokens_cache_write ?? 0);
            if (total === 0)
                continue;
            const model = parseModel(r.model);
            let firstPrompt: string | null = null;
            const prompts: Array<{
                ts: string;
                text: string;
            }> = [];
            try {
                for (const pr of (promptsStmt?.all(r.id) ?? []) as Array<{
                    ts: number;
                    data: string;
                }>) {
                    const d = JSON.parse(pr.data);
                    if (typeof d.text === "string" && d.text.trim()) {
                        const text = d.text.trim();
                        if (!firstPrompt)
                            firstPrompt = text.slice(0, PROMPT_MAX);
                        prompts.push({ ts: msToIso(pr.ts) ?? "", text: text.slice(0, 300) });
                    }
                }
            }
            catch {
            }
            const meta: SessionMeta = {
                sessionKey: `opencode:${r.id}`,
                harness: "opencode",
                sessionUuid: r.id,
                cwd: r.directory ?? null,
                gitRemote: null,
                gitBranch: null,
                title: r.title ?? null,
                firstPrompt,
                promptSamples: [],
                prompts,
                startedAt: msToIso(r.time_created),
                lastAt: msToIso(r.time_updated),
                modelMain: model,
            };
            sessions.push(meta);
            events.push({
                key: `opencode:${r.id}:agg`,
                sessionKey: meta.sessionKey,
                ts: msToIso(r.time_updated) ?? new Date(0).toISOString(),
                harness: "opencode",
                model,
                inputTokens: r.tokens_input ?? 0,
                outputTokens: (r.tokens_output ?? 0) + (r.tokens_reasoning ?? 0),
                cacheReadTokens: r.tokens_cache_read ?? 0,
                cacheW5mTokens: r.tokens_cache_write ?? 0,
                cacheW1hTokens: 0,
                cachedInputTokens: 0,
                reasoningTokens: r.tokens_reasoning ?? 0,
                sidechain: false,
                costUsd: typeof r.cost === "number" && r.cost > 0 ? r.cost : null,
            });
        }
    }
    catch (e) {
        console.error("earmark: opencode read failed:", e instanceof Error ? e.message : e);
    }
    finally {
        db?.close();
    }
    return { events, sessions };
}
function parseModel(raw: unknown): string {
    if (typeof raw !== "string" || !raw)
        return "unknown";
    try {
        const m = JSON.parse(raw);
        if (typeof m?.id === "string")
            return m.id;
    }
    catch {
        return raw;
    }
    return "unknown";
}
function msToIso(ms: unknown): string | null {
    return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null;
}
