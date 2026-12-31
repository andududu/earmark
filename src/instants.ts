export function instantOf(value: unknown): number {
    return typeof value === "string" && value ? Date.parse(value) : NaN;
}
export function latestInstantAfter(values: readonly unknown[], after = -Infinity): number {
    let best = -Infinity;
    for (const v of values) {
        const t = instantOf(v);
        if (Number.isFinite(t) && t > after && t > best)
            best = t;
    }
    return best;
}
export function anyInstantWithin(values: readonly unknown[], after: number, until: number): boolean {
    return values.some(v => { const t = instantOf(v); return Number.isFinite(t) && t > after && t <= until; });
}
export function anyUnreadableInstant(values: readonly unknown[]): boolean {
    return values.some(v => v !== null && v !== undefined && !Number.isFinite(instantOf(v)));
}
