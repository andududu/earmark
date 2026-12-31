import { useEffect, useRef, type RefObject } from "react";
export interface InputSummary {
    v: 1;
    typed: number;
    bulk: number;
    bulk_max: number;
    pasted: number;
    ime: number;
    app: number;
    untrusted: number;
    keys: number;
    key_median_ms: number | null;
    key_cv: number | null;
    ms: number | null;
}
const MAX_INTERVAL_MS = 2000;
const MAX_KEYS = 400;
const chars = (s: string | null | undefined) => (s ? Array.from(s).length : 0);
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
export class InputTracker {
    private el: HTMLElement | null = null;
    private counts = { typed: 0, bulk: 0, bulk_max: 0, pasted: 0, ime: 0, app: 0, untrusted: 0 };
    private keyTimes: number[] = [];
    private first: number | null = null;
    private onBeforeInput = (event: Event) => {
        const e = event as InputEvent;
        if (!e.isTrusted) {
            this.counts.untrusted++;
            return;
        }
        this.first ??= performance.now();
        const type = e.inputType ?? "";
        if (type === "insertText") {
            const n = chars(e.data);
            if (n <= 1)
                this.counts.typed += n;
            else {
                this.counts.bulk += n;
                this.counts.bulk_max = Math.max(this.counts.bulk_max, n);
            }
        }
        else if (type === "insertLineBreak" || type === "insertParagraph")
            this.counts.typed += 1;
        else if (type.startsWith("insertFrom") && type !== "insertFromComposition" && type !== "insertFromDictation")
            this.counts.pasted += chars(e.data ?? e.dataTransfer?.getData("text/plain"));
        else if (type === "insertCompositionText" || type === "insertReplacementText" || type === "insertFromComposition" || type === "insertFromDictation")
            this.counts.ime += Math.max(1, chars(e.data ?? e.dataTransfer?.getData("text/plain")));
    };
    private onInput = (event: Event) => { if (!event.isTrusted)
        this.counts.untrusted++; };
    private onKeyDown = (event: Event) => {
        const e = event as KeyboardEvent;
        if (!e.isTrusted) {
            this.counts.untrusted++;
            return;
        }
        if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey || e.isComposing)
            return;
        this.first ??= performance.now();
        this.keyTimes.push(e.timeStamp);
        if (this.keyTimes.length > MAX_KEYS)
            this.keyTimes.shift();
    };
    attach(el: HTMLElement | null) {
        if (el === this.el)
            return;
        this.detach();
        if (!el)
            return;
        el.addEventListener("beforeinput", this.onBeforeInput);
        el.addEventListener("input", this.onInput);
        el.addEventListener("keydown", this.onKeyDown);
        this.el = el;
    }
    get element(): HTMLElement | null { return this.el; }
    detach() {
        if (!this.el)
            return;
        this.el.removeEventListener("beforeinput", this.onBeforeInput);
        this.el.removeEventListener("input", this.onInput);
        this.el.removeEventListener("keydown", this.onKeyDown);
        this.el = null;
    }
    app(text: string | number) { this.counts.app += typeof text === "number" ? Math.max(0, text) : chars(text); }
    summary(): InputSummary {
        const intervals: number[] = [];
        for (let i = 1; i < this.keyTimes.length; i++) {
            const d = this.keyTimes[i] - this.keyTimes[i - 1];
            if (d >= 0 && d <= MAX_INTERVAL_MS)
                intervals.push(d);
        }
        let median: number | null = null, cv: number | null = null;
        if (intervals.length) {
            const sorted = [...intervals].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
            median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
            const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length;
            const sd = Math.sqrt(intervals.reduce((a, b) => a + (b - mean) ** 2, 0) / intervals.length);
            cv = mean > 0 ? sd / mean : 0;
        }
        return { v: 1, ...this.counts, keys: intervals.length, key_median_ms: median === null ? null : round(median, 1),
            key_cv: cv === null ? null : round(Math.min(cv, 1000), 3), ms: this.first === null ? null : Math.round(performance.now() - this.first) };
    }
    reset() {
        this.counts = { typed: 0, bulk: 0, bulk_max: 0, pasted: 0, ime: 0, app: 0, untrusted: 0 };
        this.keyTimes = [];
        this.first = null;
    }
}
export function useInputTracker(ref: RefObject<HTMLElement | null>, initialAppText = ""): InputTracker {
    const tracker = useRef<InputTracker | null>(null);
    if (!tracker.current) {
        tracker.current = new InputTracker();
        if (initialAppText)
            tracker.current.app(initialAppText);
    }
    useEffect(() => { tracker.current!.attach(ref.current); });
    useEffect(() => () => tracker.current!.detach(), []);
    return tracker.current;
}
