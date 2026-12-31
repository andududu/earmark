import type { DB } from "./db.js";
export const REPORT_ENDING_LINES = ["Checked at the source:", "Inferred:", "Not checked:", "Who owns this data:"] as const;
export const REPORT_ENDING_BRIEF = `Earmark: this is important work. End your final report with these four lines, filled in:
Checked at the source: (what you read in the system that holds it, and where)
Inferred: (what you concluded without reading the source)
Not checked: (what you could not or did not check)
Who owns this data: (the system, and which side owns it; has someone there already answered?)`;
export const REMINDER_HOURS = 6;
export function reportEnding(body: string): Partial<Record<"checked" | "inferred" | "not_checked" | "owner", string>> {
    const out: Partial<Record<"checked" | "inferred" | "not_checked" | "owner", string>> = {};
    const keys = { "checked at the source": "checked", "inferred": "inferred", "not checked": "not_checked", "who owns this data": "owner" } as const;
    for (const line of body.split(/\r?\n/)) {
        const m = /^\s*(?:[-*]\s*)?\**\s*(checked at the source|inferred|not checked|who owns this data)\s*:\**\s*(.*)$/i.exec(line);
        if (m)
            out[keys[m[1].toLowerCase() as keyof typeof keys]] = m[2].replace(/\*+$/, "").trim();
    }
    return out;
}
const filled = (text: string | undefined): text is string => !!text && !/^(none\.?|nothing\.?|-+|n\/?a\.?|—)$/i.test(text.trim());
export function ensureReportCaveatSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS report_caveat_reminders (
    message_id INTEGER PRIMARY KEY, request_ids_json TEXT NOT NULL, from_handle TEXT NOT NULL,
    inferred TEXT, not_checked TEXT, created_at TEXT NOT NULL)`);
}
export type ReportCaveat = {
    message_id: number;
    from: string;
    inferred: string | null;
    not_checked: string | null;
};
export function replyCaveatReminder(db: DB, assistantHandle: string | null, requestIds: number[], now = Date.now(), log: (line: string) => void = console.log): {
    report_caveats: ReportCaveat[];
    reminder: string;
} | null {
    try {
        if (!assistantHandle)
            return null;
        ensureReportCaveatSchema(db);
        const since = new Date(now - REMINDER_HOURS * 3600000).toISOString();
        const rows = db.prepare(`SELECT m.id,m.from_handle,m.body FROM ledger_messages m JOIN ledger_agents a ON a.handle=m.from_handle AND COALESCE(a.external,0)=0
      WHERE lower(m.to_addr)=lower(?) AND m.ts>=? AND m.from_handle NOT IN ('human','earmark') AND COALESCE(m.topic,'message')!='status'
        AND (m.body LIKE '%Inferred:%' OR m.body LIKE '%Not checked:%')
        AND NOT EXISTS (SELECT 1 FROM report_caveat_reminders r WHERE r.message_id=m.id)
      ORDER BY m.id DESC LIMIT 20`).all(assistantHandle, since) as {
            id: number;
            from_handle: string;
            body: string;
        }[];
        const caveats: ReportCaveat[] = [];
        for (const r of rows) {
            const e = reportEnding(r.body);
            if (!filled(e.inferred) && !filled(e.not_checked))
                continue;
            caveats.push({ message_id: r.id, from: r.from_handle, inferred: filled(e.inferred) ? e.inferred : null, not_checked: filled(e.not_checked) ? e.not_checked : null });
        }
        if (!caveats.length)
            return null;
        const insert = db.prepare("INSERT OR IGNORE INTO report_caveat_reminders(message_id,request_ids_json,from_handle,inferred,not_checked,created_at) VALUES (?,?,?,?,?,?)");
        for (const c of caveats)
            insert.run(c.message_id, JSON.stringify(requestIds), c.from, c.inferred, c.not_checked, new Date(now).toISOString());
        log(`earmark report caveats: reply to request ${requestIds.join(",")}: reminded Resident of ${caveats.map(c => `#${c.message_id} (@${c.from})`).join(", ")}`);
        const lines = caveats.map(c => `#${c.message_id} from @${c.from}:${c.inferred ? `\n  Inferred: ${c.inferred}` : ""}${c.not_checked ? `\n  Not checked: ${c.not_checked}` : ""}`);
        return { report_caveats: caveats, reminder: `Your reply is sent. Helper reports to you in the last ${REMINDER_HOURS} hours carry these caveats. If your reply used one, did it keep them? If not, resolve them (check at the source) or send a correction:\n${lines.join("\n")}` };
    }
    catch {
        return null;
    }
}
