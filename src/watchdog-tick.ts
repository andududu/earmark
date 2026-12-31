import type { DB } from "./db.js";
import { runResidentWatchdogPass, type ResidentWatchdogOptions } from "./resident-watchdog.js";
import { runResidentRuntimePass } from "./resident-runtime.js";
import { residentPickupPass } from "./resident-pickup.js";
import { telegramEscalationPass } from "./telegram-escalation.js";
import { residentDeafPass } from "./resident-deaf-alarm.js";
export const WATCHDOG_STEPS = ["recovery", "pickup", "telegram_escalation", "deaf"] as const;
export const PERF_LINE_MS = 100;
export const DEAF_EVERY_MS = 60000;
const deafLast = new WeakMap<DB, number>();
export async function residentWatchdogTick(db: DB, options: ResidentWatchdogOptions & {
    perf?: (line: string) => void;
    clock?: () => number;
    wallNow?: () => number;
}): Promise<void> {
    const clock = options.clock ?? (() => performance.now());
    const started = clock(), steps: Record<string, number> = {};
    let dispatched = false;
    const step = async (label: typeof WATCHDOG_STEPS[number], work: () => unknown) => {
        const at = clock();
        try {
            await work();
        }
        catch { }
        finally {
            steps[label] = Math.round(clock() - at);
        }
    };
    const dispatch = options.runDispatch ?? (runResidentRuntimePass as NonNullable<ResidentWatchdogOptions["runDispatch"]>);
    await step("recovery", () => runResidentWatchdogPass(db, { ...options,
        runDispatch: (...args: Parameters<typeof dispatch>) => { dispatched = true; return dispatch(...args); } }));
    await step("pickup", () => residentPickupPass(db));
    await step("telegram_escalation", () => telegramEscalationPass(db));
    const wall = (options.wallNow ?? Date.now)(), lastDeaf = deafLast.get(db);
    if (lastDeaf === undefined || wall - lastDeaf >= DEAF_EVERY_MS || wall < lastDeaf) {
        deafLast.set(db, wall);
        await step("deaf", () => residentDeafPass(db));
    }
    else
        steps.deaf = 0;
    const total = Math.round(clock() - started);
    if (options.perf && total >= PERF_LINE_MS)
        try {
            options.perf(`earmark perf: watchdog ${JSON.stringify({ wall_ms: total, steps, ...(dispatched ? { dispatched } : {}) })}`);
        }
        catch { }
}
