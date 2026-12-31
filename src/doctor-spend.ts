import type { DB } from "./db.js";
export const DOCTOR_HARD_MONTHLY_USD = 15;
export type ModelPrice = {
    promptPerMTok: number;
    completionPerMTok: number;
};
export const KNOWN_PRICES: Readonly<Record<string, ModelPrice>> = {
    "openai/gpt-6.1-sol": { promptPerMTok: 2, completionPerMTok: 10 },
};
export type SpendPurpose = "doctor" | "diagnosis";
export function ensureDoctorSpendSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_doctor_calls(id INTEGER PRIMARY KEY, month TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK(purpose IN ('doctor','diagnosis')), run_id INTEGER, model TEXT NOT NULL,
      reserved_usd REAL NOT NULL, usd REAL, prompt_tokens INTEGER, completion_tokens INTEGER,
      status TEXT NOT NULL CHECK(status IN ('reserved','settled','unsettled')), created_at TEXT NOT NULL, settled_at TEXT);
    CREATE INDEX IF NOT EXISTS resident_doctor_calls_month ON resident_doctor_calls(month)`);
}
export const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);
export function monthSpend(db: DB, month: string): number {
    ensureDoctorSpendSchema(db);
    const row = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN usd ELSE reserved_usd END),0) usd
    FROM resident_doctor_calls WHERE month=?`).get(month) as {
        usd: number;
    };
    return row.usd;
}
export function runSpend(db: DB, runId: number): number {
    ensureDoctorSpendSchema(db);
    return (db.prepare(`SELECT COALESCE(SUM(CASE WHEN status='settled' THEN usd ELSE reserved_usd END),0) usd
    FROM resident_doctor_calls WHERE run_id=?`).get(runId) as {
        usd: number;
    }).usd;
}
export function monthlyCap(configured: unknown): number {
    return typeof configured === "number" && Number.isFinite(configured) && configured >= 0
        ? Math.min(configured, DOCTOR_HARD_MONTHLY_USD) : DOCTOR_HARD_MONTHLY_USD;
}
export const validPrice = (p: ModelPrice | null | undefined): p is ModelPrice => !!p && [p.promptPerMTok, p.completionPerMTok]
    .every(v => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1000);
export function priceFor(model: string, configured?: ModelPrice | null): ModelPrice | null {
    const known = Object.hasOwn(KNOWN_PRICES, model) ? KNOWN_PRICES[model] : undefined, valid = validPrice;
    if (known && valid(configured))
        return { promptPerMTok: Math.max(known.promptPerMTok, configured.promptPerMTok),
            completionPerMTok: Math.max(known.completionPerMTok, configured.completionPerMTok) };
    return known ?? (valid(configured) ? configured : null);
}
export function worstCaseUsd(price: ModelPrice, requestBytes: number, maxTokens: number): number {
    return (Math.ceil(requestBytes / 2) + 64) * price.promptPerMTok / 1e6 + maxTokens * price.completionPerMTok / 1e6;
}
export function reserveSpend(db: DB, input: {
    purpose: SpendPurpose;
    runId: number | null;
    model: string;
    worstUsd: number;
    capUsd: number;
    runCapUsd?: number;
    now: number;
}): number | "month" | "run" {
    ensureDoctorSpendSchema(db);
    if (!(Number.isFinite(input.worstUsd) && input.worstUsd > 0))
        return "month";
    return db.transaction((): number | "month" | "run" => {
        const month = monthOf(input.now), cap = monthlyCap(input.capUsd);
        if (monthSpend(db, month) + input.worstUsd > cap + 1e-9)
            return "month";
        if (input.runCapUsd !== undefined && (input.runId === null || runSpend(db, input.runId) + input.worstUsd > input.runCapUsd + 1e-9))
            return "run";
        return Number(db.prepare(`INSERT INTO resident_doctor_calls(month,purpose,run_id,model,reserved_usd,status,created_at)
      VALUES(?,?,?,?,?,'reserved',?)`).run(month, input.purpose, input.runId, input.model, input.worstUsd, new Date(input.now).toISOString()).lastInsertRowid);
    }).immediate();
}
export type ReportedUsage = {
    usd: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
};
export function settleSpend(db: DB, id: number, usage: ReportedUsage | null, price: ModelPrice, now: number): number | null {
    const tokens = usage && Number.isFinite(usage.promptTokens) && Number.isFinite(usage.completionTokens)
        ? usage.promptTokens! * price.promptPerMTok / 1e6 + usage.completionTokens! * price.completionPerMTok / 1e6 : null;
    const usd = usage && Number.isFinite(usage.usd) && usage.usd! >= 0 ? usage.usd! : tokens;
    db.prepare(`UPDATE resident_doctor_calls SET usd=?,prompt_tokens=?,completion_tokens=?,status=?,settled_at=? WHERE id=? AND status='reserved'`)
        .run(usd, usage?.promptTokens ?? null, usage?.completionTokens ?? null, usd === null ? "unsettled" : "settled", new Date(now).toISOString(), id);
    return usd;
}
export async function budgetedChat(db: DB, input: {
    key: string;
    model: string;
    price: ModelPrice;
    capUsd: number;
    runCapUsd?: number;
    purpose: SpendPurpose;
    runId: number | null;
    body: Record<string, unknown>;
    maxTokens: number;
    timeoutMs: number;
    now: () => number;
    fetchImpl?: typeof fetch;
}): Promise<{
    data: OpenRouterResponse;
    usd: number | null;
}> {
    const body = JSON.stringify({ ...input.body, model: input.model, max_tokens: input.maxTokens, usage: { include: true },
        provider: { max_price: { prompt: input.price.promptPerMTok, completion: input.price.completionPerMTok } } });
    const id = reserveSpend(db, { purpose: input.purpose, runId: input.runId, model: input.model,
        worstUsd: worstCaseUsd(input.price, Buffer.byteLength(body), input.maxTokens), capUsd: input.capUsd, runCapUsd: input.runCapUsd, now: input.now() });
    if (typeof id !== "number")
        throw new SpendRefused(id === "run" ? "run_cap_reached" : "monthly_cap_reached");
    let data: OpenRouterResponse;
    try {
        const response = await (input.fetchImpl ?? fetch)("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST", signal: AbortSignal.timeout(input.timeoutMs), redirect: "error",
            headers: { authorization: `Bearer ${input.key}`, "content-type": "application/json" }, body
        });
        if (!response.ok)
            throw new Error(`openrouter_${response.status}`);
        data = await response.json() as OpenRouterResponse;
    }
    catch (error) {
        settleSpend(db, id, null, input.price, input.now());
        throw error;
    }
    const u = data?.usage;
    const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
    const usd = settleSpend(db, id, u ? { usd: num(u.cost), promptTokens: num(u.prompt_tokens), completionTokens: num(u.completion_tokens) } : null, input.price, input.now());
    return { data, usd };
}
export class SpendRefused extends Error {
}
export type OpenRouterToolCall = {
    id?: string;
    type?: string;
    function?: {
        name?: string;
        arguments?: string;
    };
};
export type OpenRouterResponse = {
    model?: string;
    choices?: Array<{
        finish_reason?: string;
        message?: {
            content?: string | null;
            tool_calls?: OpenRouterToolCall[];
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
    };
};
