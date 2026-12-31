import type { DB } from "./db.js";
import type { LaunchIndex } from "./launch-parents.js";
const sessionModels = new WeakMap<DB, Map<string, {
    at: string;
    model: string | null;
    ts: string | null;
}>>();
const MEMO_MAX = 20000;
export function annotateAgentModels<T extends Record<string, any>>(db: DB, rows: T[], index?: LaunchIndex, inPlace = false): Array<T & {
    model: string | null;
    model_source: "session" | "launch" | null;
    effort: string | null;
    effort_source: "launch" | null;
}> {
    const latest = db.prepare(`SELECT model,ts FROM events WHERE session_id=? AND sidechain=0 AND model NOT LIKE '<%' AND model!='unknown'
    ORDER BY rowid DESC LIMIT 1`);
    const hasParents = !index && !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='launch_parents'").get();
    const launch = hasParents ? db.prepare(`SELECT l.model,l.reasoning_effort,l.done_at FROM launch_parents p JOIN launches l ON l.id=p.launch_id
    WHERE p.child_session_uuid=? AND lower(l.machine)=lower(?) AND l.status='launched' ORDER BY p.launch_id DESC LIMIT 1`) : null;
    const clean = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 100) : null;
    const paneLaunch = launchFromPane(db);
    let memo = sessionModels.get(db);
    if (!memo || memo.size > MEMO_MAX) {
        memo = new Map();
        sessionModels.set(db, memo);
    }
    const sessionModel = (id: string, lastAt: unknown): {
        model: string | null;
        ts: string | null;
    } => {
        const at = typeof lastAt === "string" ? lastAt : null, hit = at ? memo!.get(id) : undefined;
        if (hit && hit.at === at)
            return hit;
        const row = latest.get(id) as {
            model?: string;
            ts?: string;
        } | undefined;
        const model = clean(row?.model), ts = model && typeof row?.ts === "string" ? row.ts : null;
        if (at)
            memo!.set(id, { at, model, ts });
        return { model, ts };
    };
    return rows.map(row => {
        const event = typeof row.session_id === "string" ? sessionModel(row.session_id, row.last_at) : { model: null, ts: null };
        const usable = !row.incognito && typeof row.session_uuid === "string" && typeof row.machine === "string";
        const started = !usable ? undefined : index ? index.latestLaunched(row.session_uuid, row.machine)
            : launch ? launch.get(row.session_uuid.toLowerCase(), row.machine) as LaunchModel | undefined : undefined;
        const startedRow = started ?? (usable ? paneLaunch(row.session_uuid, row.machine) : undefined);
        const launchModel = clean(startedRow?.model), effort = clean(startedRow?.reasoning_effort);
        const doneAt = typeof startedRow?.done_at === "string" ? startedRow.done_at : null;
        const used = event.model && !(launchModel && doneAt && event.ts && doneAt > event.ts) ? event.model : null;
        const fields = { model: used ?? launchModel, model_source: used ? "session" as const : launchModel ? "launch" as const : null,
            effort, effort_source: effort ? "launch" as const : null };
        return inPlace ? Object.assign(row, fields) : { ...row, ...fields };
    });
}
type LaunchModel = {
    model: string | null;
    reasoning_effort: string | null;
    done_at?: string | null;
};
function launchFromPane(db: DB): (sessionUuid: string, machine: string) => LaunchModel | undefined {
    type Get = {
        get: (...args: any[]) => unknown;
    };
    let inventory: Get | null | undefined, byId: Get | undefined;
    const panes = new Map<string, Array<{
        uuid: string;
        launchId: number;
        harness: string;
    }>>();
    return (sessionUuid, machine) => {
        if (inventory === undefined)
            inventory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tmux_inventory'").get()
                ? db.prepare("SELECT panes_json FROM tmux_inventory WHERE machine=? COLLATE NOCASE") : null;
        if (!inventory)
            return undefined;
        const key = machine.toLowerCase();
        if (!panes.has(key)) {
            let list: unknown = [];
            try {
                list = JSON.parse((inventory.get(machine) as {
                    panes_json?: string;
                } | undefined)?.panes_json ?? "[]");
            }
            catch { }
            panes.set(key, (Array.isArray(list) ? list : []).flatMap(p => p && !p.dead && Number.isSafeInteger(p.launch_id) && typeof p.session_uuid === "string"
                && p.session_uuid && typeof p.harness === "string" ? [{ uuid: p.session_uuid.toLowerCase(), launchId: p.launch_id as number, harness: p.harness as string }] : []));
        }
        const uuid = sessionUuid.toLowerCase();
        const hits = panes.get(key)!.filter(p => p.uuid === uuid);
        if (hits.length !== 1)
            return undefined;
        byId ??= db.prepare<unknown[]>("SELECT model,reasoning_effort,done_at FROM launches WHERE id=? AND lower(machine)=lower(?) AND harness=?");
        return byId.get(hits[0].launchId, machine, hits[0].harness) as LaunchModel | undefined;
    };
}
