import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactConversationText } from "../conversation-normalize.js";
import { pushTail, TAIL_TEXT_MAX, type PromptEntry, type SessionMeta, type TailEntry, type UsageEvent } from "../types.js";
const AGENTS_DIR = path.join(os.homedir(), ".openclaw", "agents");
const PROMPT_MAX = 1200;
export function collectOpenclaw(): {
    events: UsageEvent[];
    sessions: SessionMeta[];
    dbPaths: string[];
} {
    const events: UsageEvent[] = [];
    const sessions: SessionMeta[] = [];
    const dbPaths = discoverDbs();
    for (const dbPath of dbPaths) {
        let db: Database.Database | null = null;
        try {
            db = new Database(dbPath, { readonly: true, fileMustExist: true });
            const rows = db
                .prepare("SELECT session_id, entry_json FROM session_entries")
                .all() as Array<{
                session_id: string;
                entry_json: string;
            }>;
            const firstEventsStmt = db.prepare("SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq LIMIT 12");
            const tailStmt = db.prepare("SELECT event_json FROM transcript_events WHERE session_id = ? ORDER BY seq DESC LIMIT 100");
            for (const r of rows) {
                let e: any;
                try {
                    e = JSON.parse(r.entry_json);
                }
                catch {
                    continue;
                }
                const input = num(e.inputTokens);
                const output = num(e.outputTokens);
                const cacheRead = num(e.cacheRead);
                const cacheWrite = num(e.cacheWrite);
                if (input + output + cacheRead + cacheWrite === 0)
                    continue;
                let cwd: string | null = null;
                let firstPrompt: string | null = null;
                try {
                    for (const ev of firstEventsStmt.all(r.session_id) as Array<{
                        event_json: string;
                    }>) {
                        const o = JSON.parse(ev.event_json);
                        if (o?.type === "session" && typeof o.cwd === "string" && !cwd)
                            cwd = o.cwd;
                        const m = o?.message;
                        if (!firstPrompt && m?.role === "user" && typeof m.content === "string" && m.content.trim()) {
                            firstPrompt = redactConversationText(m.content.trim()).text.slice(0, PROMPT_MAX);
                        }
                        if (cwd && firstPrompt)
                            break;
                    }
                }
                catch {
                }
                const lastMs = typeof (e.lastActivityAt ?? e.updatedAt) === "number" ? (e.lastActivityAt ?? e.updatedAt) : 0;
                const tail: TailEntry[] = [];
                const prompts: PromptEntry[] = [];
                if (lastMs > 0 && Date.now() - lastMs < 6 * 3600000) {
                    try {
                        const evs = (tailStmt.all(r.session_id) as Array<{
                            event_json: string;
                        }>).reverse();
                        for (const ev of evs) {
                            const o = JSON.parse(ev.event_json);
                            if (o?.type !== "message" || typeof o.timestamp !== "string")
                                continue;
                            const m = o.message;
                            if (m?.role === "user") {
                                const raw = contentText(m.content);
                                const text = raw ? redactConversationText(raw).text : null;
                                if (text) {
                                    pushTail(tail, { ts: o.timestamp, role: "user", text: text.slice(0, TAIL_TEXT_MAX) });
                                    prompts.push({ ts: o.timestamp, text: text.slice(0, 300) });
                                    if (prompts.length > 40)
                                        prompts.shift();
                                }
                            }
                            else if (m?.role === "assistant" && Array.isArray(m.content)) {
                                for (const c of m.content) {
                                    if (c?.type === "text" && typeof c.text === "string" && c.text.trim() && c.text.trim() !== "NO_REPLY") {
                                        pushTail(tail, { ts: o.timestamp, role: "assistant", text: redactConversationText(c.text.trim()).text.slice(0, TAIL_TEXT_MAX) });
                                    }
                                    else if (c?.type === "toolCall" && typeof c.name === "string") {
                                        const hint = toolHint(c.arguments);
                                        pushTail(tail, { ts: o.timestamp, role: "tool", text: `${c.name}${hint ? ` ${hint}` : ""}`.slice(0, TAIL_TEXT_MAX) });
                                    }
                                }
                            }
                        }
                    }
                    catch {
                    }
                }
                const origin = e.origin ?? {};
                const surface = typeof origin.surface === "string" ? origin.surface : null;
                const chatType = typeof origin.chatType === "string" ? origin.chatType : null;
                const title = [
                    surface ? surface[0].toUpperCase() + surface.slice(1) : "openclaw",
                    chatType === "direct" ? "direct chat" : chatType,
                    typeof e.route === "string" ? e.route : null,
                ]
                    .filter(Boolean)
                    .join(" · ");
                const sk = `openclaw:${r.session_id}`;
                sessions.push({
                    sessionKey: sk,
                    harness: "openclaw",
                    sessionUuid: r.session_id,
                    cwd,
                    gitRemote: null,
                    gitBranch: null,
                    title,
                    firstPrompt,
                    promptSamples: [],
                    prompts,
                    tail: tail.length ? tail : undefined,
                    startedAt: msToIso(e.startedAt ?? e.sessionStartedAt),
                    lastAt: msToIso(e.lastActivityAt ?? e.updatedAt),
                    modelMain: typeof e.model === "string" ? e.model : null,
                });
                events.push({
                    key: `openclaw:${r.session_id}:agg`,
                    sessionKey: sk,
                    ts: msToIso(e.lastActivityAt ?? e.updatedAt) ?? new Date(0).toISOString(),
                    harness: "openclaw",
                    model: typeof e.model === "string" ? e.model : "unknown",
                    inputTokens: input,
                    outputTokens: output,
                    cacheReadTokens: cacheRead,
                    cacheW5mTokens: cacheWrite,
                    cacheW1hTokens: 0,
                    cachedInputTokens: 0,
                    reasoningTokens: 0,
                    sidechain: false,
                    costUsd: typeof e.estimatedCostUsd === "number" && e.estimatedCostUsd > 0 ? e.estimatedCostUsd : null,
                });
            }
        }
        catch (err) {
            console.error(`earmark: openclaw read failed (${dbPath}):`, err instanceof Error ? err.message : err);
        }
        finally {
            db?.close();
        }
    }
    return { events, sessions, dbPaths };
}
export function discoverDbs(): string[] {
    const out: string[] = [];
    if (!fs.existsSync(AGENTS_DIR))
        return out;
    for (const agent of fs.readdirSync(AGENTS_DIR)) {
        const p = path.join(AGENTS_DIR, agent, "agent", "openclaw-agent.sqlite");
        if (fs.existsSync(p))
            out.push(p);
    }
    return out;
}
function contentText(content: unknown): string | null {
    if (typeof content === "string")
        return content.trim() || null;
    if (Array.isArray(content)) {
        const t = content
            .filter((c: any) => c?.type === "text" && typeof c.text === "string")
            .map((c: any) => c.text)
            .join("\n")
            .trim();
        return t || null;
    }
    return null;
}
function toolHint(args: unknown): string {
    if (!args || typeof args !== "object")
        return "";
    const a = args as Record<string, unknown>;
    for (const k of ["command", "file_path", "path", "query", "url", "message"]) {
        if (typeof a[k] === "string" && (a[k] as string).trim())
            return (a[k] as string).trim().slice(0, 120);
    }
    return "";
}
function num(v: unknown): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;
}
function msToIso(ms: unknown): string | null {
    return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null;
}
