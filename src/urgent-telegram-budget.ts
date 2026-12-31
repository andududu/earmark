import type { DB } from "./db.js";
export const URGENT_TELEGRAM_LIMITS = { device: 3, fleet: 6, windowMs: 3600000 } as const;
export const URGENT_CAP_REASON = "urgent cap reached";
export const URGENT_CAP_SUFFIX = `\n\n(${URGENT_CAP_REASON})`;
export function admitUrgentTelegram(db: DB, machine: string, sender: string, now = Date.now(), options: {
    systemRecovery?: boolean;
} = {}): boolean {
    db.exec(`CREATE TABLE IF NOT EXISTS urgent_telegram_admissions (
    id INTEGER PRIMARY KEY, machine TEXT NOT NULL, admitted_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_urgent_telegram_admitted ON urgent_telegram_admissions(admitted_at);
  CREATE INDEX IF NOT EXISTS idx_urgent_telegram_device ON urgent_telegram_admissions(machine,admitted_at);`);
    const hub = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get()
        ? db.prepare("SELECT machine FROM resident_profile WHERE id='resident'").get() as {
            machine: string;
        } | undefined : undefined;
    if (hub?.machine === machine && (sender === "resident-health-guard" ||
        (sender === "earmark" && options.systemRecovery === true)))
        return true;
    const counts = db.prepare(`SELECT COUNT(*) fleet, COALESCE(SUM(machine=?),0) device
    FROM urgent_telegram_admissions WHERE admitted_at>?`).get(machine, now - URGENT_TELEGRAM_LIMITS.windowMs) as {
        fleet: number;
        device: number;
    };
    if (counts.device >= URGENT_TELEGRAM_LIMITS.device || counts.fleet >= URGENT_TELEGRAM_LIMITS.fleet)
        return false;
    db.prepare("INSERT INTO urgent_telegram_admissions(machine,admitted_at) VALUES (?,?)").run(machine, now);
    return true;
}
