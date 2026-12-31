import type { PricingRow, UsageEvent } from "./types.js";
export const SEED_PRICING: PricingRow[] = [
    { model: "gemini-4-neon", inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.15, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.15, estimated: false },
    { model: "gemini-4-hydrogen", inputPerMtok: 1.5, outputPerMtok: 7.5, cacheReadPerMtok: 0.075, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.075, estimated: false },
    { model: "claude-fable-5", inputPerMtok: 10, outputPerMtok: 50, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-fable-5-1", inputPerMtok: 10, outputPerMtok: 50, cacheReadPerMtok: 0.25, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-fable-5*", inputPerMtok: 10, outputPerMtok: 50, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-opus-5-6", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-5-5", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-sonnet-5-5", inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.1, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-haiku-5-5", inputPerMtok: 0.1, outputPerMtok: 0.5, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-5", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-4-8", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-4-7", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-4-6", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-sonnet-5", inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-sonnet-4-6", inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-haiku-4-5", inputPerMtok: 1, outputPerMtok: 5, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-haiku-4-5-20251001", inputPerMtok: 1, outputPerMtok: 5, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: false },
    { model: "claude-opus-5*", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-sonnet-5*", inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: 0.1, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-haiku-5*", inputPerMtok: 0.1, outputPerMtok: 0.5, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-opus-4*", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-sonnet-4*", inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "claude-*", inputPerMtok: 5, outputPerMtok: 25, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: null, estimated: true },
    { model: "gpt-6-astra", inputPerMtok: 10, outputPerMtok: 50, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 1, estimated: false },
    { model: "gpt-6.1-sol", inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.1, estimated: false },
    { model: "gpt-6-sol", inputPerMtok: 2, outputPerMtok: 10, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.2, estimated: false },
    { model: "gpt-6-luna", inputPerMtok: 0.1, outputPerMtok: 0.5, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.01, estimated: false },
    { model: "gpt-6*", inputPerMtok: 10, outputPerMtok: 50, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 1, estimated: true },
    { model: "gpt-5.6-sol", inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.4, estimated: false },
    { model: "gpt-5.6-luna", inputPerMtok: 0.2, outputPerMtok: 1.2, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.02, estimated: false },
    { model: "gpt-5*", inputPerMtok: 1.25, outputPerMtok: 10, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.125, estimated: true },
    { model: "o3*", inputPerMtok: 2, outputPerMtok: 8, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.5, estimated: true },
    { model: "o4*", inputPerMtok: 1.1, outputPerMtok: 4.4, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.275, estimated: true },
    { model: "gpt-4*", inputPerMtok: 2, outputPerMtok: 8, cacheReadPerMtok: null, cacheW5mPerMtok: null, cacheW1hPerMtok: null, cachedInputPerMtok: 0.5, estimated: true },
];
export interface ResolvedRates {
    input: number;
    output: number;
    cacheRead: number;
    cacheW5m: number;
    cacheW1h: number;
    cachedInput: number;
    estimated: boolean;
    matched: string | null;
}
export function resolveRates(model: string, rows: PricingRow[]): ResolvedRates | null {
    let best: PricingRow | null = null;
    let bestLen = -1;
    for (const r of rows) {
        if (r.model.endsWith("*")) {
            const prefix = r.model.slice(0, -1);
            if (model.startsWith(prefix) && prefix.length > bestLen) {
                best = r;
                bestLen = prefix.length;
            }
        }
        else if (r.model === model) {
            best = r;
            bestLen = Number.MAX_SAFE_INTEGER;
        }
    }
    if (!best)
        return null;
    const input = best.inputPerMtok;
    return {
        input,
        output: best.outputPerMtok,
        cacheRead: best.cacheReadPerMtok ?? input * 0.1,
        cacheW5m: best.cacheW5mPerMtok ?? input * 1.25,
        cacheW1h: best.cacheW1hPerMtok ?? input * 2,
        cachedInput: best.cachedInputPerMtok ?? input * 0.1,
        estimated: best.estimated,
        matched: best.model,
    };
}
export const LONG_CONTEXT: Record<string, {
    over: number;
    input: number;
    cache: number;
    output: number;
}> = {
    "gpt-6.1-sol": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-6-sol": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-6-luna": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-6-astra": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-6*": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-5.6-sol": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "gpt-5.6-luna": { over: 272000, input: 2, cache: 2, output: 1.5 },
    "claude-haiku-5-5": { over: 100000, input: 5, cache: 5, output: 5 },
    "claude-haiku-5*": { over: 100000, input: 5, cache: 5, output: 5 },
};
export const PRICING_REVISION = "1";
export function promptTokens(ev: UsageEvent): number {
    if (ev.harness === "codex" || ev.cachedInputTokens > 0)
        return ev.inputTokens;
    return ev.inputTokens + ev.cacheReadTokens + ev.cacheW5mTokens + ev.cacheW1hTokens;
}
export function costOf(ev: UsageEvent, rows: PricingRow[]): number {
    const base = resolveRates(ev.model, rows);
    if (!base)
        return 0;
    const tier = base.matched ? LONG_CONTEXT[base.matched] : undefined;
    const r = tier && promptTokens(ev) > tier.over
        ? { ...base, input: base.input * tier.input, output: base.output * tier.output, cacheRead: base.cacheRead * tier.cache,
            cacheW5m: base.cacheW5m * tier.cache, cacheW1h: base.cacheW1h * tier.cache, cachedInput: base.cachedInput * tier.cache }
        : base;
    const M = 1000000;
    if (ev.harness === "codex" || ev.cachedInputTokens > 0) {
        const fresh = Math.max(0, ev.inputTokens - ev.cachedInputTokens);
        return (fresh * r.input + ev.cachedInputTokens * r.cachedInput + ev.outputTokens * r.output) / M;
    }
    return ((ev.inputTokens * r.input +
        ev.outputTokens * r.output +
        ev.cacheReadTokens * r.cacheRead +
        ev.cacheW5mTokens * r.cacheW5m +
        ev.cacheW1hTokens * r.cacheW1h) /
        M);
}
export function isPriced(model: string, rows: PricingRow[]): boolean {
    return resolveRates(model, rows) !== null;
}
