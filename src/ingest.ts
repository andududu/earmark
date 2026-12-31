import type { DB } from "./db.js";
import { getOrCreateMachine, loadPricing } from "./db.js";
import { costOf, PRICING_REVISION } from "./pricing.js";
import { normalizeRemote } from "./remote.js";
import { filterIngest, type ConversationGateReport } from "./ignore.js";
import { TAIL_MAX, type IngestBatch, type PricingRow, type SessionMeta, type TailEntry } from "./types.js";
import { storeConversationMessages, validateConversationMessages } from "./conversation-store.js";
import { redactConversationText } from "./conversation-normalize.js";
import { recordCodexSubagent } from "./no-session.js";
export class Ingestor {
    private pricing: PricingRow[];
    constructor(private db: DB) {
        this.pricing = loadPricing(db);
    }
    refreshPricing() {
        this.pricing = loadPricing(this.db);
    }
    ingest(batch: IngestBatch): {
        events: number;
        sessions: number;
        conversation?: {
            schemaVersion: 1;
            accepted: number;
            stored: number;
            excluded: number;
            withheld: number;
            withheldReason: string | null;
        };
    } {
        const db = this.db;
        if (!Array.isArray(batch.sessions) || !Array.isArray(batch.events) || batch.sessions.some(s => !s ||
            typeof s.sessionUuid !== "string" || !s.sessionUuid || s.sessionUuid.length > 1024 ||
            typeof s.harness !== "string" || !["codex", "claude-code", "opencode", "openclaw", "antigravity", "api"].includes(s.harness) ||
            s.sessionKey !== `${s.harness}:${s.sessionUuid}`))
            throw new Error("Invalid ingest session identity");
        const requestedConversations = batch.conversation === undefined ? null : validateConversationMessages(batch.conversation);
        if (requestedConversations !== null && batch.conversationSchemaVersion !== 1)
            throw new Error("Unsupported conversation schema version");
        if (requestedConversations)
            batch = { ...batch, conversation: requestedConversations.map(message => {
                    if (message.text === null)
                        return message;
                    const safe = redactConversationText(message.text);
                    return safe.redacted ? { ...message, text: safe.text, bodyStatus: "redacted" as const } : message;
                }) };
        batch = { ...batch, sessions: batch.sessions.map(redactSessionText) };
        const machineId = getOrCreateMachine(db, batch.machineName);
        const gate: ConversationGateReport = { withheld: 0, reason: null };
        batch = db.transaction(() => filterIngest(db, batch, machineId, gate))();
        const imports = db.prepare("SELECT session_uuid,event_count,history_until FROM session_imports WHERE machine=?").all(batch.machineName) as {
            session_uuid: string;
            event_count: number;
            history_until: string | null;
        }[];
        const copies = new Map(imports.map((r) => [`codex:${r.session_uuid}`, r.event_count]));
        const claudeCopies = new Map(imports.filter((r) => r.history_until).map((r) => [`claude-code:${r.session_uuid}`, Date.parse(r.history_until!)]));
        batch = { ...batch, events: batch.events.filter((e) => (!copies.has(e.sessionKey) || Number(e.key.slice(e.sessionKey.length + 1)) > copies.get(e.sessionKey)!)
                && (!claudeCopies.has(e.sessionKey) || !(Date.parse(e.ts) <= claudeCopies.get(e.sessionKey)!))) };
        const placed = new Set((db.prepare(`SELECT c.source_uuid FROM session_copies c JOIN launches l ON l.id=c.launch_id
      WHERE l.machine=? AND l.harness='claude-code'`).all(batch.machineName) as {
            source_uuid: string;
        }[]).map((r) => `claude-code:${r.source_uuid}`));
        if (placed.size)
            batch = { ...batch, events: batch.events.filter((e) => !placed.has(e.sessionKey)), sessions: batch.sessions.filter((s) => !placed.has(s.sessionKey)),
                ...(batch.conversation ? { conversation: batch.conversation.filter((m) => !placed.has(m.sessionKey)) } : {}) };
        if (batch.spoolReplay !== true && batch.machineInfo) {
            db.prepare("UPDATE machines SET info_json = ? WHERE id = ?").run(JSON.stringify(batch.machineInfo), machineId);
        }
        if (batch.spoolReplay !== true && batch.agentVersion) {
            db.prepare("UPDATE machines SET agent_version = ? WHERE id = ?").run(batch.agentVersion, machineId);
        }
        for (const hs of batch.harnessState ?? []) {
            db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(`harness_state:${machineId}:${hs.harness}`, JSON.stringify(hs));
        }
        const upSession = db.prepare(`
      INSERT INTO sessions (id, machine_id, harness, session_uuid, cwd, git_remote, git_branch,
        title, first_prompt, prompt_samples_json, prompts_json, tail_json, started_at, last_at, model_main, tmux_target)
      VALUES (@id,@machine_id,@harness,@session_uuid,@cwd,@git_remote,@git_branch,
        @title,@first_prompt,@prompt_samples_json,@prompts_json,@tail_json,@started_at,@last_at,@model_main,@tmux_target)
      ON CONFLICT(id) DO UPDATE SET
        tmux_target = COALESCE(excluded.tmux_target, sessions.tmux_target),
        cwd = COALESCE(excluded.cwd, sessions.cwd),
        git_remote = COALESCE(excluded.git_remote, sessions.git_remote),
        git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
        title = COALESCE(excluded.title, sessions.title),
        first_prompt = COALESCE(sessions.first_prompt, excluded.first_prompt),
        prompt_samples_json = COALESCE(excluded.prompt_samples_json, sessions.prompt_samples_json),
        prompts_json = CASE WHEN excluded.prompts_json IS NOT NULL
          AND LENGTH(COALESCE(excluded.prompts_json,'')) >= LENGTH(COALESCE(sessions.prompts_json,''))
          THEN excluded.prompts_json ELSE sessions.prompts_json END,
        tail_json = COALESCE(excluded.tail_json, sessions.tail_json),
        started_at = COALESCE(MIN(sessions.started_at, excluded.started_at), sessions.started_at, excluded.started_at),
        last_at = COALESCE(MAX(sessions.last_at, excluded.last_at), sessions.last_at, excluded.last_at),
        model_main = COALESCE(sessions.model_main, excluded.model_main)
    `);
        const upEvent = db.prepare(`
      INSERT INTO events (key, session_id, machine_id, ts, harness, model,
        input_tokens, output_tokens, cache_read_tokens, cache_w5m_tokens, cache_w1h_tokens,
        cached_input_tokens, reasoning_tokens, cost_usd, cost_src, sidechain)
      VALUES (@key,@session_id,@machine_id,@ts,@harness,@model,
        @input_tokens,@output_tokens,@cache_read_tokens,@cache_w5m_tokens,@cache_w1h_tokens,
        @cached_input_tokens,@reasoning_tokens,@cost_usd,@cost_src,@sidechain)
      ON CONFLICT(key) DO UPDATE SET
        input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
        cache_read_tokens=excluded.cache_read_tokens, cache_w5m_tokens=excluded.cache_w5m_tokens,
        cache_w1h_tokens=excluded.cache_w1h_tokens, cached_input_tokens=excluded.cached_input_tokens,
        reasoning_tokens=excluded.reasoning_tokens, cost_usd=excluded.cost_usd, cost_src=excluded.cost_src
    `);
        for (const s of batch.sessions) {
            if (s.gitRemote)
                s.gitRemote = normalizeRemote(s.gitRemote);
        }
        for (const s of batch.sessions) {
            if (!s.marker?.project || !s.marker.dir)
                continue;
            const existing = db
                .prepare("SELECT id FROM rules WHERE kind='cwd_prefix' AND pattern=?")
                .get(s.marker.dir) as {
                id: number;
            } | undefined;
            if (existing)
                continue;
            let proj = db.prepare("SELECT id FROM projects WHERE name = ?").get(s.marker.project) as {
                id: number;
            } | undefined;
            if (!proj) {
                const info = db
                    .prepare("INSERT INTO projects (name, description, auto) VALUES (?,?,0)")
                    .run(s.marker.project, s.marker.description ?? `From .earmark marker in ${s.marker.dir}`);
                proj = { id: Number(info.lastInsertRowid) };
            }
            db.prepare("INSERT INTO rules (kind, pattern, project_id, priority) VALUES ('cwd_prefix', ?, ?, 3)").run(s.marker.dir, proj.id);
        }
        const sessionIds: string[] = [];
        const tx = db.transaction((b: IngestBatch) => {
            for (const s of b.sessions) {
                const id = `${machineId}:${s.sessionKey}`;
                sessionIds.push(id);
                upSession.run({
                    id,
                    machine_id: machineId,
                    harness: s.harness,
                    session_uuid: s.sessionUuid,
                    cwd: s.cwd,
                    git_remote: s.gitRemote,
                    git_branch: s.gitBranch,
                    title: s.title,
                    first_prompt: s.firstPrompt,
                    prompt_samples_json: s.promptSamples.length ? JSON.stringify(s.promptSamples) : null,
                    prompts_json: s.prompts?.length ? JSON.stringify(s.prompts) : null,
                    tail_json: s.tail?.length
                        ? mergeTail((db.prepare("SELECT tail_json FROM sessions WHERE id = ?").get(id) as {
                            tail_json: string | null;
                        } | undefined)
                            ?.tail_json ?? null, s.tail)
                        : null,
                    tmux_target: s.tmux ?? null,
                    started_at: s.startedAt,
                    last_at: s.lastAt,
                    model_main: s.modelMain,
                });
                if (s.harness === "codex" && s.subagentUuid)
                    recordCodexSubagent(db, machineId, s.subagentUuid, id, s.sessionUuid);
            }
            for (const e of b.events) {
                upEvent.run({
                    key: `${machineId}:${e.key}`,
                    session_id: `${machineId}:${e.sessionKey}`,
                    machine_id: machineId,
                    ts: e.ts,
                    harness: e.harness,
                    model: e.model,
                    input_tokens: e.inputTokens,
                    output_tokens: e.outputTokens,
                    cache_read_tokens: e.cacheReadTokens,
                    cache_w5m_tokens: e.cacheW5mTokens,
                    cache_w1h_tokens: e.cacheW1hTokens,
                    cached_input_tokens: e.cachedInputTokens,
                    reasoning_tokens: e.reasoningTokens,
                    cost_usd: e.costUsd ?? costOf(e, this.pricing),
                    cost_src: e.costUsd != null ? "source" : "imputed",
                    sidechain: e.sidechain ? 1 : 0,
                });
            }
            if (b.conversation?.length) {
                for (const message of b.conversation) {
                    const identity = db.prepare("SELECT harness,session_uuid,cwd FROM sessions WHERE id=?").get(`${machineId}:${message.sessionKey}`) as {
                        harness: string;
                        session_uuid: string;
                        cwd: string | null;
                    } | undefined;
                    if (!identity || identity.harness !== message.harness || identity.session_uuid !== message.sessionUuid ||
                        typeof identity.cwd !== "string" || !identity.cwd.startsWith("/"))
                        throw new Error("Conversation session identity is unavailable");
                }
                storeConversationMessages(db, machineId, b.conversation);
            }
        });
        tx(batch);
        this.applyRules(sessionIds);
        return { events: batch.events.length, sessions: batch.sessions.length,
            ...(requestedConversations !== null ? { conversation: { schemaVersion: 1 as const, accepted: requestedConversations.length,
                    stored: batch.conversation?.length ?? 0, excluded: requestedConversations.length - (batch.conversation?.length ?? 0),
                    withheld: gate.withheld, withheldReason: gate.reason } } : {}) };
    }
    reapplyAllRules(): void {
        const ids = this.db
            .prepare(`SELECT s.id FROM sessions s LEFT JOIN assignments a ON a.session_id = s.id
         WHERE a.session_id IS NULL OR a.source = 'rule'`)
            .all() as Array<{
            id: string;
        }>;
        this.applyRules(ids.map((r) => r.id));
    }
    private applyRules(sessionIds: string[]) {
        const db = this.db;
        const rules = db
            .prepare("SELECT kind, pattern, project_id, priority, machine_id FROM rules ORDER BY priority, LENGTH(pattern) DESC")
            .all() as Array<{
            kind: string;
            pattern: string;
            project_id: number;
            priority: number;
            machine_id: number | null;
        }>;
        for (const id of sessionIds) {
            const existing = db
                .prepare("SELECT source FROM assignments WHERE session_id = ?")
                .get(id) as {
                source: string;
            } | undefined;
            if (existing && existing.source !== "rule")
                continue;
            const row = db
                .prepare("SELECT git_remote, cwd, machine_id FROM sessions WHERE id = ?")
                .get(id) as {
                git_remote: string | null;
                cwd: string | null;
                machine_id: number;
            } | undefined;
            if (!row)
                continue;
            let projectId: number | null = null;
            for (const r of rules) {
                if (r.machine_id !== null && r.machine_id !== row.machine_id)
                    continue;
                if (r.kind === "git_remote" && row.git_remote && r.pattern === row.git_remote) {
                    projectId = r.project_id;
                    break;
                }
                if (r.kind === "cwd_prefix" && row.cwd && row.cwd.startsWith(r.pattern)) {
                    projectId = r.project_id;
                    break;
                }
            }
            if (!projectId && row.git_remote)
                projectId = this.seedRepoProject(row.git_remote);
            if (projectId) {
                db.prepare(`INSERT INTO assignments (session_id, project_id, source, confidence)
           VALUES (?,?, 'rule', 1.0)
           ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id,
             source='rule', confidence=1.0, classified_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(id, projectId);
            }
        }
    }
    private seedRepoProject(remote: string): number {
        const db = this.db;
        const short = remote.split("/").pop() || remote;
        let name = short;
        const clash = db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as {
            id: number;
        } | undefined;
        if (clash)
            name = remote.split("/").slice(-2).join("/");
        const info = db
            .prepare("INSERT INTO projects (name, description, auto) VALUES (?,?,1) ON CONFLICT(name) DO NOTHING")
            .run(name, `Auto-created from repository ${remote}`);
        const projectId = info.lastInsertRowid && info.changes > 0
            ? Number(info.lastInsertRowid)
            : (db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as {
                id: number;
            }).id;
        db.prepare("INSERT INTO rules (kind, pattern, project_id, priority) VALUES ('git_remote', ?, ?, 10) ON CONFLICT(kind, pattern) DO NOTHING").run(remote, projectId);
        return projectId;
    }
    repriceForRevision(): number | null {
        const done = this.db.prepare("SELECT v FROM meta WHERE k = 'pricing_revision'").get() as {
            v: string;
        } | undefined;
        if (done?.v === PRICING_REVISION)
            return null;
        const n = this.reprice();
        this.db.prepare("INSERT INTO meta(k, v) VALUES ('pricing_revision', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(PRICING_REVISION);
        return n;
    }
    reprice(): number {
        this.refreshPricing();
        const rows = this.db
            .prepare(`SELECT key, harness, model, input_tokens, output_tokens, cache_read_tokens,
                cache_w5m_tokens, cache_w1h_tokens, cached_input_tokens, reasoning_tokens
         FROM events WHERE cost_src = 'imputed'`)
            .all() as Array<Record<string, any>>;
        const upd = this.db.prepare("UPDATE events SET cost_usd = ? WHERE key = ?");
        const tx = this.db.transaction(() => {
            for (const r of rows) {
                const cost = costOf({
                    key: r.key,
                    sessionKey: "",
                    ts: "",
                    harness: r.harness,
                    model: r.model,
                    inputTokens: r.input_tokens,
                    outputTokens: r.output_tokens,
                    cacheReadTokens: r.cache_read_tokens,
                    cacheW5mTokens: r.cache_w5m_tokens,
                    cacheW1hTokens: r.cache_w1h_tokens,
                    cachedInputTokens: r.cached_input_tokens,
                    reasoningTokens: r.reasoning_tokens,
                    sidechain: false,
                }, this.pricing);
                upd.run(cost, r.key);
            }
        });
        tx();
        return rows.length;
    }
}
export function redactSessionText<S extends Pick<SessionMeta, "title" | "firstPrompt" | "promptSamples" | "prompts" | "tail">>(s: S): S {
    const r = (text: string) => redactConversationText(text).text;
    return {
        ...s,
        title: typeof s.title === "string" ? r(s.title) : s.title,
        firstPrompt: typeof s.firstPrompt === "string" ? r(s.firstPrompt) : s.firstPrompt,
        promptSamples: Array.isArray(s.promptSamples) ? s.promptSamples.map((t) => typeof t === "string" ? r(t) : t) : s.promptSamples,
        prompts: Array.isArray(s.prompts) ? s.prompts.map((p) => p && typeof p.text === "string" ? { ...p, text: r(p.text) } : p) : s.prompts,
        tail: Array.isArray(s.tail) ? s.tail.map((t) => t && typeof t.text === "string" ? { ...t, text: r(t.text) } : t) : s.tail,
    };
}
function mergeTail(oldJson: string | null, add: TailEntry[]): string {
    let prev: TailEntry[] = [];
    try {
        prev = oldJson ? (JSON.parse(oldJson) as TailEntry[]) : [];
    }
    catch {
        prev = [];
    }
    const seen = new Set(prev.map((t) => `${t.ts}|${t.role}|${t.text}`));
    const merged = [...prev];
    for (const t of add) {
        const k = `${t.ts}|${t.role}|${t.text}`;
        if (!seen.has(k)) {
            merged.push(t);
            seen.add(k);
        }
    }
    merged.sort((a, b) => a.ts.localeCompare(b.ts));
    return JSON.stringify(merged.slice(-TAIL_MAX));
}
