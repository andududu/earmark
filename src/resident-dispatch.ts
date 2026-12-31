import type { DB } from "./db.js";
export type DispatchState = {
    checked_at: string;
    session_uuid: string | null;
    launch_id: number | null;
    gate: string;
    active: boolean;
    pending: number;
    newest_request_id: number | null;
    wake_request_id: number | null;
    evidence: Record<string, string | number | boolean | null>;
};
const KEY = "resident_dispatch_state";
const HISTORY = "resident_dispatch_history";
export function readResidentDispatch(db: DB): DispatchState | null {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(KEY) as {
            v: string;
        } | undefined)?.v ?? "null");
    }
    catch {
        return null;
    }
}
export function dispatchHistory(db: DB): DispatchState[] {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(HISTORY) as {
            v: string;
        } | undefined)?.v ?? "[]");
    }
    catch {
        return [];
    }
}
export function recordResidentDispatch(db: DB, state: DispatchState): void {
    db.transaction(() => {
        const prior = readResidentDispatch(db);
        if (JSON.stringify(prior) === JSON.stringify(state))
            return;
        const same = (value: DispatchState) => JSON.stringify({ ...value, checked_at: undefined,
            evidence: Object.fromEntries(Object.entries(value.evidence).filter(([key]) => !key.startsWith("observer_") || key === "observer_phase")) });
        if (!prior || same(prior) !== same(state)) {
            const history = [...dispatchHistory(db), state].slice(-100);
            db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(HISTORY, JSON.stringify(history));
        }
        db.prepare("INSERT INTO meta(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(KEY, JSON.stringify(state));
    })();
}
