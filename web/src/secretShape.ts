const SHAPES: RegExp[] = [
    /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/,
    /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
    /\b(?:api[_-]?key|secret|password|passphrase|token|credential)\s*[:=]\s*\S{8,}/i,
    /\b[A-Fa-f0-9]{32,}\b/,
    /\b(?:sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{16,}\b/,
    /\bsk-ant-[a-z0-9]+-[A-Za-z0-9_-]{16,}/,
    /\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-){1,3}[A-Za-z0-9_]{20,}/,
    /\bem_[a-z]+_[A-Za-z0-9]{16,}/,
    /\b(?:password|passphrase)\s+is\s+(?=\S{7,})(?=\S*\d)\S+/i,
    /\b(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}\b/,
];
export const looksLikeSecret = (text: string): boolean => SHAPES.some(p => p.test(text));
export function splitSecret(text: string): {
    value: string;
    rest: string;
} | null {
    let best: RegExpExecArray | null = null;
    for (const p of SHAPES) {
        const m = p.exec(text);
        if (m && (!best || m.index < best.index))
            best = m;
    }
    if (!best)
        return null;
    const block = SHAPES[0].exec(text);
    if (block && block.index >= best.index && block.index < best.index + best[0].length)
        best = block;
    const label = /^(?:(?:bearer|basic)\s+|(?:api[_-]?key|secret|password|passphrase|token|credential)\s*[:=]\s*|(?:password|passphrase)\s+is\s+)/i.exec(best[0]);
    const start = best.index + (label ? label[0].length : 0), end = best.index + best[0].length;
    return { value: text.slice(start, end), rest: (text.slice(0, start) + text.slice(end)).replace(/[ \t]{2,}/g, " ").trim() };
}
