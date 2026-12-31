import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { browserDictationPage, Dictation, dictatedDraft, joinText, openDictationMicrophone, type DictationDeps, type DictationSocket, type DictationState } from "./dictation";
import type { InputTracker } from "./inputProvenance";
import { dictationEvidence, followEdit, type DictationEvidence, type DictationSegment } from "./dictationSegments";
import { followsEnd, isFollowField, scrollToEnd } from "./dictationFollow";
import "./components/dictation.css";
export type DictationFinish = null | "busy" | Promise<string | null>;
export interface DictationControl {
    state: DictationState;
    onToggle: () => void;
    level: () => number;
    onCancel: () => void;
}
const DEPS: DictationDeps = {
    async ticket() {
        const access = await api.dictationAccess();
        if (!access.dictation?.available)
            throw new Error(access.dictation?.reason ?? "Dictation is not available.");
        return api.dictationTicket(access.csrf_token ?? null);
    },
    microphone: openDictationMicrophone,
    page: browserDictationPage(),
    socket: url => new WebSocket(url) as unknown as DictationSocket,
    timer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: id => clearTimeout(id),
};
let holder: Dictation | null = null;
export function useDictation(options: {
    value: string;
    onChange: (value: string) => void;
    tracker?: InputTracker | null;
    onError: (message: string) => void;
    onNotice?: (message: string) => void;
    maxLength: number;
}): {
    control: DictationControl;
    halt: () => void;
    finish: () => DictationFinish;
    evidence: (draft: string, sent: string) => DictationEvidence | null;
} {
    const latest = useRef(options);
    latest.current = options;
    const [state, setState] = useState<DictationState>("idle");
    const base = useRef(""), counted = useRef(0), full = useRef(false);
    const drafted = useRef<string | null>(null), finishing = useRef<Promise<string | null> | null>(null), interrupted = useRef(false);
    const segments = useRef<DictationSegment[]>([]), live = useRef<DictationSegment | null>(null), seen = useRef(options.value);
    const follow = (value: string) => {
        if (value === seen.current)
            return;
        segments.current = followEdit(live.current ? [...segments.current, live.current] : segments.current, seen.current, value);
        live.current = null;
        seen.current = value;
    };
    follow(options.value);
    const pin = useRef(false);
    const field = () => { const node = latest.current.tracker?.element; return isFollowField(node) ? node : null; };
    useLayoutEffect(() => {
        if (!pin.current)
            return;
        pin.current = false;
        const node = field();
        if (node)
            scrollToEnd(node);
    });
    const dictation = useMemo(() => new Dictation(DEPS, {
        text: (committed, partial) => {
            const now = latest.current, heard = joinText(committed, partial), length = Array.from(heard).length;
            now.tracker?.app(length - counted.current);
            counted.current = Math.max(counted.current, length);
            const draft = dictatedDraft(base.current, heard, now.maxLength);
            drafted.current = draft.text;
            segments.current = followEdit(segments.current, seen.current, draft.text);
            const before = joinText(base.current), start = before ? before.length + 1 : 0, said = draft.text.slice(start);
            live.current = said.trim() ? { start, end: draft.text.length, text: said } : null;
            seen.current = draft.text;
            const node = field();
            pin.current = draft.text !== now.value && !!node && followsEnd(node);
            now.onChange(draft.text);
            if (draft.clipped && !full.current) {
                full.current = true;
                now.onError("This message is full, so dictation stopped.");
                dictation.stop();
            }
        },
        state: setState,
        startTiming: timing => console.debug("dictation:start", timing),
        error: message => { interrupted.current = true; latest.current.onError(message); },
        notice: message => { const now = latest.current; (now.onNotice ?? now.onError)(message); },
    }), []);
    useEffect(() => () => { interrupted.current = true; dictation.cancel(); }, [dictation]);
    return {
        control: {
            state,
            level: () => dictation.level(),
            onToggle: () => {
                if (dictation.current !== "idle") {
                    dictation.stop();
                    return;
                }
                if (holder !== dictation)
                    holder?.cancel();
                holder = dictation;
                latest.current.onError("");
                latest.current.onNotice?.("");
                base.current = latest.current.value;
                counted.current = 0;
                full.current = false;
                drafted.current = null;
                follow(base.current);
                if (live.current) {
                    segments.current = [...segments.current, live.current];
                    live.current = null;
                }
                void dictation.start();
            },
            onCancel: () => { dictation.cancel(); live.current = null; latest.current.onChange(base.current); },
        },
        halt: () => { interrupted.current = true; dictation.cancel(); },
        finish: () => {
            if (finishing.current)
                return "busy";
            if (dictation.current === "idle")
                return null;
            interrupted.current = false;
            const done = dictation.finish().then(() => {
                finishing.current = null;
                return interrupted.current ? null : drafted.current ?? latest.current.value;
            });
            finishing.current = done;
            return done;
        },
        evidence: (draft, sent) => {
            follow(draft);
            return dictationEvidence(live.current ? [...segments.current, live.current] : segments.current, draft, sent);
        },
    };
}
