import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";
import type { DictationState } from "../dictation";
import type { DictationControl } from "../useDictation";
const BARS = 36;
const TICK_MS = 55;
export const formatElapsed = (ms: number) => {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};
export function DictationButton({ control, className, disabled }: {
    control: DictationControl;
    className: string;
    disabled?: boolean;
}) {
    const idle = control.state === "idle";
    return <button type="button" className={`${className} dictation-mic${idle ? "" : ` on ${control.state}`}`} disabled={disabled} aria-pressed={!idle} aria-label={idle ? "Dictate" : "Stop dictating"} title={idle ? "Dictate" : "Stop dictating"} onClick={control.onToggle}><Icon name="mic" size={15}/></button>;
}
export default function DictationBar({ state, level, onStop, onCancel }: {
    state: Exclude<DictationState, "idle">;
    level: () => number;
    onStop: () => void;
    onCancel: () => void;
}) {
    const [elapsed, setElapsed] = useState(0);
    const [bars, setBars] = useState<number[]>(() => Array(BARS).fill(0));
    const since = useRef<number | null>(null);
    const levelRef = useRef(level);
    levelRef.current = level;
    const listening = state === "listening";
    useEffect(() => {
        if (!listening)
            return;
        if (since.current === null)
            since.current = Date.now();
        const id = setInterval(() => {
            setElapsed(Date.now() - (since.current ?? Date.now()));
            let value = 0;
            try {
                value = levelRef.current();
            }
            catch { }
            setBars(old => [...old.slice(1), value]);
        }, TICK_MS);
        return () => clearInterval(id);
    }, [listening]);
    useEffect(() => { if (state === "starting") {
        since.current = null;
        setElapsed(0);
        setBars(Array(BARS).fill(0));
    } }, [state]);
    const label = state === "starting" ? "Starting" : state === "finishing" ? "Transcribing…" : "Listening";
    return <div className={`dictation-bar ${state}`} role="group" aria-label="Dictation">
    <span className="dictation-dot" aria-hidden="true"/>
    <span className="dictation-label">{label}</span>
    {listening && <>
      <span className="dictation-wave" aria-hidden="true">
        {bars.map((v, i) => <i key={i} style={{ height: `${Math.round(10 + v * 90)}%` }}/>)}
      </span>
      <time className="dictation-time" aria-label="Recording time">{formatElapsed(elapsed)}</time>
    </>}
    {state === "finishing" && <span className="dictation-spinner" aria-hidden="true"/>}
    <span className="dictation-actions">
      <button type="button" className="dictation-stop" onClick={onStop} disabled={state === "finishing"}><Icon name="check" size={13}/>Done</button>
      <button type="button" className="dictation-cancel" onClick={onCancel}><Icon name="x" size={13}/>Cancel</button>
    </span>
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{label}</span>
  </div>;
}
