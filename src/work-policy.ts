import type { DB } from "./db.js";
import { deviceStatuses, type DeviceStatus } from "./subscription-usage.js";
import { chooseClaudeWorkModel, weekPace } from "./claude-model-policy.js";
import { ANTIGRAVITY_LAUNCH_EFFORT, ANTIGRAVITY_LAUNCH_MODEL, CLAUDE_LAUNCH_EFFORT, CLAUDE_WORK_EFFORT, CODEX_LAUNCH_EFFORT, CODEX_LAUNCH_MODEL, MODEL_ALIASES, antigravityEffort, } from "./launch-defaults.js";
import { modelFamily } from "./harness-versions.js";
export type EffortClass = "heavy" | "work" | "routine";
export const EFFORT_RULES: ReadonlyArray<readonly [
    EffortClass,
    string,
    RegExp
]> = [
    ["heavy", "code_review", /\b(code|pr|pull request|security|design|architecture) review\b|\breview (the |this |a |that )?(pr|pull request|diff|branch|code|change)s?\b/i],
    ["heavy", "build", /\b(implement|build|refactor|rewrite|migrate|port|architect|design)\b[^.\n]{0,60}\b(feature|system|module|service|app|engine|pipeline|policy|api|ui|page|tool|integration|support)\b/i],
    ["heavy", "research_report", /\b(deep research|research report|literature review|deep dive|investigat\w*|root cause|due diligence|strategy|audit)\b/i],
    ["heavy", "long_form_for_siteowner", /\b(proposal|whitepaper|memo|business plan|report for siteowner|write[- ]?up for siteowner|monthly review)\b/i],
    ["work", "research", /\bresearch\w*/i],
    ["routine", "phone", /\b(phone|iphone|ipad|tap|swipe|scroll)\b/i],
    ["routine", "fixed_pull", /\bpull\b(?! requests?)|\b(sync|backup|archive|mirror|metrics|pulse|snapshot|health)\b/i],
    ["routine", "check_in", /\b(heartbeat|check[- ]?in|status update|ping|keep[- ]alive|digest|triage|reminder)\b/i],
    ["work", "code", /\b(code|fix|bug|patch|pr|commit|test|script|deploy)\b/i],
    ["work", "writing", /\b(write|draft|summar\w*|report|analy[sz]\w*|plan|research|review|evidence|wiki|page|post|article|email)\b/i],
];
export type EffortDecision = {
    class: EffortClass;
    rule: string;
};
export type TaskText = {
    prompt: string;
    system?: string | null;
    job?: {
        name?: string | null;
        description?: string | null;
    } | null;
};
export const ROUTINE_HEAD_CHARS = 200;
export function classifyEffort(task: string | TaskText): EffortDecision {
    if (typeof task === "string") {
        for (const [klass, rule, pattern] of EFFORT_RULES)
            if (pattern.test(task))
                return { class: klass, rule };
        return { class: "work", rule: "default" };
    }
    const job = task.job ?? null;
    const full = [task.prompt, task.system ?? "", job?.name ?? "", job?.description ?? ""].join("\n");
    const head = job ? [job.name ?? "", job.description ?? "", task.prompt.slice(0, ROUTINE_HEAD_CHARS)].join("\n") : null;
    for (const [klass, rule, pattern] of EFFORT_RULES) {
        if (klass === "routine" ? head !== null && pattern.test(head) : pattern.test(full))
            return { class: klass, rule };
    }
    return { class: "work", rule: "default" };
}
const flatTask = (task: string | TaskText) => typeof task === "string" ? task
    : [task.prompt, task.system ?? "", task.job?.name ?? "", task.job?.description ?? ""].join("\n");
export const IMPORTANT_RULES: ReadonlyArray<readonly [
    string,
    RegExp
]> = [
    ["money", /\b(invoice|payment|pay|refund|price|pricing|cost|budget|bank|tax|salary|eur|usd|\$\d|€\d)\b/i],
    ["accounts", /\b(account|login|subscription|billing|contract|legal|pension)\b/i],
    ["external_facts", /\b(fact[- ]?check|verify|source|citation|evidence|market|competitor|regulation|law)\b/i],
    ["for_siteowner_or_guest", /\b(siteowner|guest|external-contact|for you|reply to|answer (him|them))\b/i],
];
export function importantTask(task: string | TaskText): {
    important: boolean;
    rule: string;
} {
    const effort = classifyEffort(task), text = flatTask(task);
    if (effort.class !== "routine")
        return { important: true, rule: `${effort.class}:${effort.rule}` };
    for (const [rule, pattern] of IMPORTANT_RULES)
        if (pattern.test(text))
            return { important: true, rule };
    return { important: false, rule: `routine:${effort.rule}` };
}
export const CODEX_WORK_ASTRA = MODEL_ALIASES["astra-latest"].model;
const codexWeek = (w: {
    bucket_id: string;
    window_minutes: number | null;
}) => w.window_minutes === 10080 || w.bucket_id === "seven_day";
export type WorkPolicy = {
    harness: string;
    model: string;
    effort: string;
    model_reason: string;
    effort_reason: string;
    effort_class: EffortClass | null;
    effort_rule: string | null;
    used_percent: number | null;
    elapsed_percent: number | null;
    model_source: ModelSource;
};
export type ModelSource = "named" | "defaulted" | "upgraded" | "pinned";
const WEAKER_CLAUDE = new Set(["opus", "sonnet", "haiku"]);
const WEAKER_CODEX = new Set(["gpt-6-astra", "gpt-6.1-sol"]);
const ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const higher = (a: string, b: string) => ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;
export type WorkInput = {
    machine: string;
    harness: string;
    model: string | null;
    effort: string | null;
    task: string | TaskText;
    claudeDefault: string;
    codexDefault: string | null;
    claudePace: boolean;
    pinned?: boolean;
};
export function chooseWork(db: DB, input: WorkInput, now = Date.now(), statuses: (db: DB, now: number) => DeviceStatus[] = deviceStatuses): WorkPolicy {
    const { harness } = input;
    let named = input.model !== null;
    const important = classifyEffort(input.task).class !== "routine";
    const weaker = named && !input.pinned && important && !/\[[0-9]+[km]\]$/.test(input.model!) &&
        (harness === "claude-code" ? input.claudePace && WEAKER_CLAUDE.has(modelFamily(input.model) ?? "") : harness === "codex" && WEAKER_CODEX.has(input.model!));
    let model_source: ModelSource = named ? (input.pinned ? "pinned" : "named") : "defaulted";
    let model: string, model_reason: string, overPace = true;
    let used_percent: number | null = null, elapsed_percent: number | null = null;
    if (harness === "claude-code") {
        if ((!named || weaker) && input.claudePace) {
            const c = chooseClaudeWorkModel(db, input.machine, input.claudeDefault, now, statuses);
            model = c.model;
            model_reason = c.reason;
            used_percent = c.used_percent;
            elapsed_percent = c.elapsed_percent;
            overPace = c.reason === "over_pace" || c.reason === "under_pace_stale" || c.reason.startsWith("unknown:");
            if (weaker) {
                if (c.reason === "under_pace") {
                    model_source = "upgraded";
                    named = false;
                    model_reason = `upgraded_from:${input.model}`;
                }
                else {
                    model = input.model!;
                    model_reason = `named,${c.reason}`;
                }
            }
        }
        else {
            model = input.model ?? input.claudeDefault;
            model_reason = named ? "named" : "default";
            const pace = paceOf(db, input.machine, "claude", now, statuses, w => w.bucket_id === "seven_day");
            overPace = !("used" in pace) || pace.used >= pace.elapsed;
            if ("used" in pace) {
                used_percent = pace.used;
                elapsed_percent = Math.round(pace.elapsed);
            }
        }
    }
    else if (harness === "codex") {
        const otherwise = input.codexDefault || CODEX_LAUNCH_MODEL;
        const pace = paceOf(db, input.machine, "codex", now, statuses, codexWeek);
        if ("used" in pace) {
            used_percent = pace.used;
            elapsed_percent = Math.round(pace.elapsed);
        }
        overPace = !("used" in pace) || pace.used >= pace.elapsed;
        if (weaker && "used" in pace && !overPace) {
            model = CODEX_WORK_ASTRA;
            model_reason = `upgraded_from:${input.model}`;
            model_source = "upgraded";
            named = false;
        }
        else if (named) {
            model = input.model!;
            model_reason = weaker ? `named,${"used" in pace ? "over_pace" : "unknown:" + pace.unknown}` : "named";
        }
        else if (!("used" in pace)) {
            model = otherwise;
            model_reason = `unknown:${pace.unknown}`;
        }
        else if (overPace) {
            model = otherwise;
            model_reason = "over_pace";
        }
        else {
            model = CODEX_WORK_ASTRA;
            model_reason = "under_pace";
        }
    }
    else {
        model = input.model ?? ANTIGRAVITY_LAUNCH_MODEL;
        model_reason = named ? "named" : "default";
    }
    const today = harness === "codex" ? CODEX_LAUNCH_EFFORT
        : harness === "antigravity" ? antigravityEffort(model) ?? ANTIGRAVITY_LAUNCH_EFFORT
            : !named && input.claudePace ? CLAUDE_WORK_EFFORT : CLAUDE_LAUNCH_EFFORT;
    if (input.effort)
        return { harness, model, effort: input.effort, model_reason, effort_reason: "named", effort_class: null, effort_rule: null, used_percent, elapsed_percent, model_source };
    const decision = classifyEffort(input.task);
    let wanted = decision.class === "heavy" ? "xhigh" : decision.class === "work" ? "high" : today;
    const guards: string[] = [];
    if (harness === "antigravity" && wanted !== today) {
        wanted = today;
        guards.push("model_cap");
    }
    if (harness === "claude-code" && wanted === "xhigh") {
        const family = modelFamily(model);
        if (family !== "fable" && family !== "opus") {
            wanted = "high";
            guards.push("model_cap");
        }
        else if (overPace) {
            wanted = "high";
            guards.push("pace_guard");
        }
    }
    let effort = harness === "antigravity" ? today : higher(today, wanted);
    if (harness === "codex" && effort === "xhigh" && overPace) {
        effort = "high";
        guards.push("pace_guard");
    }
    return { harness, model, effort, model_reason, effort_reason: `${decision.class}:${decision.rule}${guards.map(g => "," + g).join("")}`,
        effort_class: decision.class, effort_rule: decision.rule, used_percent, elapsed_percent, model_source };
}
function paceOf(db: DB, machine: string, provider: string, now: number, statuses: (db: DB, now: number) => DeviceStatus[], isWeek: (w: {
    bucket_id: string;
    window_minutes: number | null;
}) => boolean) {
    try {
        const d = statuses(db, now).find(s => s.provider === provider && s.machine.toLowerCase() === machine.toLowerCase());
        return weekPace(d, now, isWeek);
    }
    catch {
        return { unknown: "usage_unreadable" } as const;
    }
}
export function ensureWorkPolicySchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS launch_work_policy (
    launch_id INTEGER PRIMARY KEY, harness TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    model_reason TEXT NOT NULL, effort_reason TEXT NOT NULL, effort_class TEXT, effort_rule TEXT,
    used_percent REAL, elapsed_percent REAL, created_at TEXT NOT NULL)`);
    const columns = (db.prepare("PRAGMA table_info(launch_work_policy)").all() as {
        name: string;
    }[]).map(c => c.name);
    if (!columns.includes("model_source"))
        db.exec("ALTER TABLE launch_work_policy ADD COLUMN model_source TEXT");
}
export function recordWorkPolicy(db: DB, launchId: number, p: WorkPolicy, now = Date.now()): void {
    ensureWorkPolicySchema(db);
    db.prepare(`INSERT OR REPLACE INTO launch_work_policy(launch_id,harness,model,effort,model_reason,effort_reason,effort_class,effort_rule,used_percent,elapsed_percent,created_at,model_source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(launchId, p.harness, p.model, p.effort, p.model_reason, p.effort_reason, p.effort_class, p.effort_rule, p.used_percent, p.elapsed_percent, new Date(now).toISOString(), p.model_source);
}
export const workPolicyLine = (launchId: number, machine: string, p: WorkPolicy) => `earmark launch policy: launch ${launchId} on ${machine}: ${p.harness} ${p.model} (${p.model_source}, ${p.model_reason}) at ${p.effort} (${p.effort_reason})` +
    (p.used_percent !== null ? `; week ${p.used_percent}% used, ${p.elapsed_percent}% gone` : "");
