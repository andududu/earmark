import { diagnosticStatus } from "../../scripts/diagnostic-text.mjs";
import Anthropic from "@anthropic-ai/sdk";
import type { DB } from "../db.js";
import { VAULT_OPEN_FAILED, resolveOpenRouterKey, inlineClassifierKey } from "../provider-credentials.js";
import { classifierKeySource } from "../provider-credential-vault.js";
import type { EarmarkConfig, PromptEntry } from "../types.js";
import { classifierProjects, CLASSIFIER_PROJECTS } from "./project-labels.js";
import { may, credentialChoice, outboundFetch } from "../outbound.js";
interface Candidate {
    id: string;
    harness: string;
    cwd: string | null;
    title: string | null;
    first_prompt: string | null;
    prompt_samples_json: string | null;
    prompts_json: string | null;
    spend: number;
}
interface Registry {
    id: number;
    name: string;
    description: string | null;
}
interface Run {
    start: number;
    project_id: number | null;
    new_project: {
        name: string;
        description: string;
    } | null;
    confidence: number;
}
export interface ClassifyReport {
    considered: number;
    assigned: number;
    segmented: number;
    created: number;
    leftUnassigned: number;
    skippedReason?: string;
}
export async function classifyUnassigned(db: DB, cfg: EarmarkConfig, limit = 40, options: {
    llm?: LlmCall;
} = {}): Promise<ClassifyReport> {
    const none: ClassifyReport = { considered: 0, assigned: 0, segmented: 0, created: 0, leftUnassigned: 0 };
    if (!classifierLlmEnabled(cfg))
        return { ...none, skippedReason: "classifier disabled" };
    const candidates = db
        .prepare(`SELECT s.id, s.harness, s.cwd, s.title, s.first_prompt, s.prompt_samples_json, s.prompts_json,
              COALESCE((SELECT SUM(cost_usd) FROM events e WHERE e.session_id = s.id), 0) AS spend
       FROM sessions s
       LEFT JOIN assignments a ON a.session_id = s.id
       WHERE a.session_id IS NULL
         AND (s.title IS NOT NULL OR s.first_prompt IS NOT NULL)
       ORDER BY spend DESC
       LIMIT ?`)
        .all(limit) as Candidate[];
    if (candidates.length === 0)
        return none;
    const registry = classifierProjects(db, true);
    const llm = options.llm ?? makeLlm(cfg, undefined, db);
    const report: ClassifyReport = { ...none, considered: candidates.length };
    for (const c of candidates) {
        const prompts: PromptEntry[] = c.prompts_json ? safeParse(c.prompts_json) ?? [] : [];
        try {
            if (prompts.length >= 2) {
                const ok = await segmentSession(db, cfg, llm, registry, c, prompts, report);
                if (!ok)
                    report.leftUnassigned++;
            }
            else {
                const ok = await classifyWhole(db, cfg, llm, registry, c, report);
                if (!ok)
                    report.leftUnassigned++;
            }
        }
        catch (e) {
            console.error(`earmark: classify call failed${diagnosticStatus(e) ? ` (HTTP ${diagnosticStatus(e)})` : ""}; provider details withheld`);
            break;
        }
    }
    return report;
}
async function classifyWhole(db: DB, cfg: EarmarkConfig, llm: LlmCall, registry: Registry[], c: Candidate, report: ClassifyReport): Promise<boolean> {
    const evidence = JSON.stringify({
        harness: c.harness,
        cwd: c.cwd,
        session_title: c.title,
        first_prompt: c.first_prompt,
        later_prompts: c.prompt_samples_json ? safeParse(c.prompt_samples_json) : [],
    }, null, 1);
    const text = await llm(wholeSystemPrompt(registry) + feedbackBlock(db), evidence);
    if (!db.prepare("SELECT 1 FROM sessions WHERE id=?").get(c.id))
        return false;
    if (db.prepare("SELECT 1 FROM assignments WHERE session_id=?").get(c.id))
        return true;
    const v = parseRun(text);
    if (!v || v.confidence < cfg.classifier.minConfidence)
        return false;
    const pid = resolveProject(db, registry, v, report);
    if (!pid)
        return false;
    if (assignIfUnassigned(db, c.id, pid, v.confidence))
        report.assigned++;
    return true;
}
async function segmentSession(db: DB, cfg: EarmarkConfig, llm: LlmCall, registry: Registry[], c: Candidate, prompts: PromptEntry[], report: ClassifyReport, opts: {
    assignDominant: boolean;
    primaryPid?: number | null;
} = { assignDominant: true }): Promise<boolean> {
    const evidence = JSON.stringify({
        harness: c.harness,
        cwd: c.cwd,
        session_title: c.title,
        prompts: prompts.map((p, i) => ({ i, at: p.ts.slice(11, 16), text: p.text })),
    }, null, 1);
    const text = await llm(segmentSystemPrompt(registry) + feedbackBlock(db), evidence);
    if (!db.prepare("SELECT 1 FROM sessions WHERE id=?").get(c.id))
        return false;
    if (opts.assignDominant && db.prepare("SELECT 1 FROM assignments WHERE session_id=?").get(c.id))
        return true;
    const runs = parseRuns(text, prompts.length);
    if (!runs.length)
        return false;
    const resolved = runs.map((r) => ({
        ...r,
        pid: r.confidence >= cfg.classifier.minConfidence ? resolveProject(db, registry, r, report) : null,
    }));
    const merged: typeof resolved = [];
    for (const r of resolved) {
        const last = merged[merged.length - 1];
        if (last && last.pid === r.pid)
            continue;
        merged.push(r);
    }
    const distinct = new Set(merged.map((r) => r.pid).filter((p): p is number => p !== null));
    if (distinct.size === 0)
        return false;
    const coverage = new Map<number, number>();
    merged.forEach((r, i) => {
        if (r.pid === null)
            return;
        const end = i + 1 < merged.length ? merged[i + 1].start : prompts.length;
        coverage.set(r.pid, (coverage.get(r.pid) ?? 0) + (end - r.start));
    });
    const dominant = [...coverage.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (opts.assignDominant) {
        const avgConf = merged.filter((r) => r.pid !== null).reduce((s, r) => s + r.confidence, 0) / distinct.size;
        if (!assignIfUnassigned(db, c.id, dominant, Math.min(1, avgConf)))
            return true;
        report.assigned++;
    }
    if (distinct.size > 1) {
        const primary = opts.assignDominant ? dominant : (opts.primaryPid ?? dominant);
        const totalCovered = [...coverage.values()].reduce((a, b) => a + b, 0) || 1;
        const ins = db.prepare(`INSERT INTO session_tags (session_id, project_id, source, confidence, share) VALUES (?,?,'llm',?,?)
       ON CONFLICT(session_id, project_id) DO UPDATE SET confidence=excluded.confidence, share=excluded.share`);
        let tagged = false;
        for (const pid of distinct) {
            if (pid === primary)
                continue;
            const conf = Math.max(...merged.filter((r) => r.pid === pid).map((r) => r.confidence));
            ins.run(c.id, pid, conf, (coverage.get(pid) ?? 0) / totalCovered);
            tagged = true;
        }
        if (tagged)
            report.segmented++;
    }
    return true;
}
export async function auditRuleAssigned(db: DB, cfg: EarmarkConfig, opts: {
    projectId?: number;
    limit?: number;
    llm?: LlmCall;
} = {}): Promise<ClassifyReport> {
    const none: ClassifyReport = { considered: 0, assigned: 0, segmented: 0, created: 0, leftUnassigned: 0 };
    if (!classifierLlmEnabled(cfg))
        return { ...none, skippedReason: "classifier disabled" };
    const candidates = db
        .prepare(`SELECT s.id, s.harness, s.cwd, s.title, s.first_prompt, s.prompt_samples_json, s.prompts_json,
              a.project_id AS primary_pid,
              COALESCE((SELECT SUM(cost_usd) FROM events e WHERE e.session_id = s.id), 0) AS spend
       FROM sessions s
       JOIN assignments a ON a.session_id = s.id AND a.source = 'rule'
       WHERE s.prompts_json IS NOT NULL AND json_array_length(s.prompts_json) >= 4
         AND NOT EXISTS (SELECT 1 FROM session_tags t WHERE t.session_id = s.id)
         ${opts.projectId ? "AND a.project_id = @pid" : ""}
       ORDER BY spend DESC LIMIT @limit`)
        .all({ limit: opts.limit ?? 20, ...(opts.projectId ? { pid: opts.projectId } : {}) }) as Array<Candidate & {
        primary_pid: number;
    }>;
    if (!candidates.length)
        return none;
    const registry = classifierProjects(db, true);
    const llm = opts.llm ?? makeLlm(cfg, undefined, db);
    const report: ClassifyReport = { ...none, considered: candidates.length };
    for (const c of candidates) {
        const prompts: PromptEntry[] = c.prompts_json ? safeParse(c.prompts_json) ?? [] : [];
        if (prompts.length < 2)
            continue;
        try {
            await segmentSession(db, cfg, llm, registry, c, prompts, report, { assignDominant: false, primaryPid: c.primary_pid });
        }
        catch (e) {
            console.error(`earmark: audit failed${diagnosticStatus(e) ? ` (HTTP ${diagnosticStatus(e)})` : ""}; provider details withheld`);
            break;
        }
    }
    return report;
}
function resolveProject(db: DB, registry: Registry[], v: Run, report: ClassifyReport): number | null {
    if (v.project_id !== null && registry.some((r) => r.id === v.project_id))
        return v.project_id;
    if (v.new_project?.name) {
        const existing = classifierProjects(db).find(p => p.name === v.new_project!.name);
        if (existing)
            return existing.id;
        if (db.prepare("SELECT 1 FROM projects WHERE name=?").get(v.new_project.name))
            return null;
        const info = db
            .prepare("INSERT INTO projects (name, description, auto) VALUES (?,?,1)")
            .run(v.new_project.name, v.new_project.description);
        const id = Number(info.lastInsertRowid);
        registry.push({ id, name: v.new_project.name, description: v.new_project.description });
        report.created++;
        return id;
    }
    return null;
}
function assignIfUnassigned(db: DB, sessionId: string, projectId: number, confidence: number): boolean {
    return db.prepare(`INSERT INTO assignments (session_id, project_id, source, confidence) VALUES (?,?,'llm',?)
     ON CONFLICT(session_id) DO NOTHING`).run(sessionId, projectId, confidence).changes > 0;
}
function registryBlock(registry: Registry[]): string {
    return JSON.stringify(registry.map((r) => ({ id: r.id, name: r.name, description: r.description ?? "" })), null, 1);
}
function feedbackBlock(db: DB): string {
    const rows = db
        .prepare(`SELECT f.kind, f.evidence, p.name FROM classifier_feedback f
       JOIN (${CLASSIFIER_PROJECTS}) p ON p.id = f.project_id WHERE p.name IS NOT NULL ORDER BY f.id DESC LIMIT 12`)
        .all() as Array<{
        kind: string;
        evidence: string;
        name: string;
    }>;
    if (!rows.length)
        return "";
    const lines = rows.map((r) => `- "${r.evidence.replace(/"/g, "'")}" → ${r.kind === "not" ? "NOT " : ""}${r.name}`);
    return ["", "The user has corrected past classifications — follow these precedents:", ...lines].join("\n");
}
const SHARED_RULES = [
    "- Strongly prefer an existing project when the work plausibly belongs to it.",
    "- Propose new_project only for clearly distinct recurring work, with a short reusable name (not a task description).",
    "- One-off trivial work with no clear project: project_id null, new_project null, confidence 0.",
    "- confidence reflects how sure you are of the specific assignment.",
].join("\n");
function wholeSystemPrompt(registry: Registry[]): string {
    return [
        "You assign AI coding-assistant work sessions to projects for usage attribution.",
        "A project is a stream of related work (a product, a repo, a life/admin topic, an investigation).",
        "",
        "Existing projects:",
        registryBlock(registry),
        "",
        "Given one session's evidence, respond with ONLY a JSON object, no prose, no code fences:",
        '{"project_id": <id or null>, "new_project": {"name": "...", "description": "..."} | null, "confidence": <0..1>}',
        "",
        "Rules:",
        SHARED_RULES,
    ].join("\n");
}
function segmentSystemPrompt(registry: Registry[]): string {
    return [
        "You split one AI coding-assistant work session into project segments for usage attribution.",
        "A session is a container: the user may pursue several unrelated projects in it, one after another.",
        "A project is a stream of related work (a product, a repo, a life/admin topic, an investigation).",
        "",
        "Existing projects:",
        registryBlock(registry),
        "",
        "You get the session's chronological user prompts, numbered from 0. Group them into contiguous runs",
        "by project. Respond with ONLY a JSON object, no prose, no code fences:",
        '{"segments": [{"start": <first prompt index of the run>, "project_id": <id or null>,',
        ' "new_project": {"name": "...", "description": "..."} | null, "confidence": <0..1>}, ...]}',
        "",
        "Rules:",
        "- The first segment must have start 0; starts strictly ascending; a run lasts until the next start.",
        "- Prefer FEW segments — split only when the topic clearly changes to a different project.",
        "  Follow-ups, corrections, and tangents inside the same effort are NOT new segments.",
        SHARED_RULES,
    ].join("\n");
}
export type LlmCall = (system: string, user: string) => Promise<string>;
export function classifierLlmEnabled(cfg: EarmarkConfig): boolean {
    return may("classifier", cfg);
}
export function makeLlm(cfg: EarmarkConfig, modelOverride?: string, db?: DB, options: {
    credentialRoot?: string;
    use?: "classifier" | "summary";
} = {}): LlmCall {
    const use = options.use ?? "classifier";
    if (!may(use, cfg))
        return async () => { throw new Error("Classifier model calls disabled: explicitly opt in and name a provider."); };
    const model = modelOverride ?? cfg.classifier.model;
    if (cfg.classifier.provider === "openrouter") {
        let refused: string | null = null;
        return async (system, user) => {
            if (!may(use, cfg))
                throw new Error("Classifier model calls disabled.");
            if (refused)
                throw new Error(refused);
            const { key, reason, source: keySource } = await resolveOpenRouterKey(cfg, { vault: classifierKeySource(db), root: options.credentialRoot });
            if (!key) {
                const why = reason ?? "no OpenRouter key (Settings, classifier.apiKey or OPENROUTER_API_KEY)";
                if (why === VAULT_OPEN_FAILED)
                    refused = why;
                throw new Error(why);
            }
            const resp = await outboundFetch(use, cfg, globalThis.fetch, { service: "openrouter", source: keySource! })("https://openrouter.ai/api/v1/chat/completions", {
                method: "POST", redirect: "error",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify({
                    model,
                    max_tokens: 900,
                    messages: [
                        { role: "system", content: system },
                        { role: "user", content: user },
                    ],
                }),
            });
            if (!resp.ok)
                throw Object.assign(new Error(`openrouter ${resp.status}`), { status: resp.status });
            const data = (await resp.json()) as any;
            const text = data?.choices?.[0]?.message?.content;
            if (typeof text !== "string")
                throw new Error("openrouter: no text in response");
            return text;
        };
    }
    return async (system, user) => {
        if (!may(use, cfg))
            throw new Error("Classifier model calls disabled.");
        const source = credentialChoice("anthropic", cfg);
        const configured = source !== "environment" ? inlineClassifierKey(cfg, "anthropic") : null;
        const environment = source !== "configured";
        const client = new Anthropic({ apiKey: configured || (environment ? process.env.ANTHROPIC_API_KEY : null) || null,
            authToken: environment ? process.env.ANTHROPIC_AUTH_TOKEN ?? null : null,
            fetch: outboundFetch(use, cfg, globalThis.fetch, { service: "anthropic", source: configured ? "legacy_config" : "env" }), baseURL: "https://api.anthropic.com" });
        const resp = await client.messages.create({
            model,
            max_tokens: 900,
            system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content: user }],
        });
        return resp.content
            .filter((b) => b.type === "text")
            .map((b) => (b as {
            text: string;
        }).text)
            .join("");
    };
}
function extractJson(text: string): any | null {
    const cleaned = text
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```\s*$/, "");
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start)
        return null;
    try {
        return JSON.parse(cleaned.slice(start, end + 1));
    }
    catch {
        return null;
    }
}
function normalizeRun(v: any): Run | null {
    if (!v || typeof v !== "object")
        return null;
    return {
        start: typeof v.start === "number" ? Math.max(0, Math.floor(v.start)) : 0,
        project_id: typeof v.project_id === "number" ? v.project_id : null,
        new_project: v.new_project && typeof v.new_project.name === "string"
            ? { name: v.new_project.name.slice(0, 60), description: String(v.new_project.description ?? "").slice(0, 300) }
            : null,
        confidence: typeof v.confidence === "number" ? Math.max(0, Math.min(1, v.confidence)) : 0,
    };
}
function parseRun(text: string): Run | null {
    const v = extractJson(text);
    return v ? normalizeRun({ ...v, start: 0 }) : null;
}
function parseRuns(text: string, promptCount: number): Run[] {
    const v = extractJson(text);
    if (!v || !Array.isArray(v.segments))
        return [];
    const runs = v.segments.map(normalizeRun).filter((r: Run | null): r is Run => r !== null && r.start < promptCount);
    runs.sort((a: Run, b: Run) => a.start - b.start);
    if (!runs.length)
        return [];
    runs[0].start = 0;
    const out: Run[] = [runs[0]];
    for (const r of runs.slice(1)) {
        if (r.start > out[out.length - 1].start)
            out.push(r);
    }
    return out;
}
function safeParse(s: string): any | null {
    try {
        return JSON.parse(s);
    }
    catch {
        return null;
    }
}
