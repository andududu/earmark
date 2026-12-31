export interface DictationSegment {
    start: number;
    end: number;
    text: string;
}
export interface DictationEvidence {
    segments: DictationSegment[];
}
export const DICTATION_SEGMENTS_MAX = 20;
const WORD = /[\p{L}\p{N}]/u;
const word = (text: string, at: number) => at >= 0 && at < text.length && WORD.test(text[at]);
export function changedRegion(before: string, after: string): {
    from: number;
    beforeTo: number;
    afterTo: number;
} | null {
    if (before === after)
        return null;
    const limit = Math.min(before.length, after.length);
    let from = 0;
    while (from < limit && before[from] === after[from])
        from++;
    let tail = 0;
    while (tail < limit - from && before[before.length - 1 - tail] === after[after.length - 1 - tail])
        tail++;
    if (from > 0 && /[\uD800-\uDBFF]/.test(before[from - 1] ?? ""))
        from--;
    if (tail > 0 && /[\uDC00-\uDFFF]/.test(before[before.length - tail] ?? ""))
        tail--;
    return { from, beforeTo: before.length - tail, afterTo: after.length - tail };
}
export function followEdit(segments: readonly DictationSegment[], before: string, after: string): DictationSegment[] {
    const edit = changedRegion(before, after);
    if (!edit)
        return [...segments];
    const shift = edit.afterTo - edit.beforeTo, kept: DictationSegment[] = [];
    const glued = (at: number) => word(after, at - 1) && word(after, at);
    for (const segment of segments) {
        if (segment.end < edit.from || (segment.end === edit.from && !glued(segment.end)))
            kept.push(segment);
        else if (segment.start > edit.beforeTo || (segment.start === edit.beforeTo && !glued(segment.start + shift)))
            kept.push({ ...segment, start: segment.start + shift, end: segment.end + shift });
    }
    return kept.filter(segment => after.slice(segment.start, segment.end) === segment.text);
}
export function dictationEvidence(segments: readonly DictationSegment[], draft: string, sent: string): DictationEvidence | null {
    const trimmed = draft.trim();
    if (!trimmed || !sent.endsWith(trimmed))
        return null;
    const shift = sent.length - trimmed.length - (draft.length - draft.trimStart().length);
    const moved = segments
        .map(segment => ({ start: segment.start + shift, end: segment.end + shift, text: segment.text }))
        .filter(segment => segment.text && segment.start >= sent.length - trimmed.length && segment.end <= sent.length && sent.slice(segment.start, segment.end) === segment.text)
        .sort((a, b) => a.start - b.start)
        .filter((segment, index, all) => index === 0 || segment.start >= all[index - 1].end)
        .slice(0, DICTATION_SEGMENTS_MAX);
    return moved.length ? { segments: moved } : null;
}
