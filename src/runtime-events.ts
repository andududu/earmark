import { randomUUID } from "node:crypto";
import type { Pane } from "./tmux-runtime.js";
export const RUNTIME_OUTCOMES = ["no_panes", "checking", "stopped", "disabled", "quiet", "unidentified", "composer_busy", "waiting", "no_mail", "already_notified", "changed", "sending", "sent", "submitted", "submission_unconfirmed", "check_failed", "inbox_failed", "send_failed", "report_failed"] as const;
export type RuntimeOutcome = typeof RUNTIME_OUTCOMES[number];
export type RuntimeEvent = {
    event_id: string;
    occurred_at: string;
    pane_id: string | null;
    session_uuid: string | null;
    launch_id: number | null;
    outcome: RuntimeOutcome;
    message_id: number | null;
};
export class RuntimeJournal {
    private previous = new Map<string, RuntimeOutcome>();
    private pending: {
        event: RuntimeEvent;
        cwd?: string;
    }[] = [];
    record(outcome: RuntimeOutcome, pane?: Pane, cwd?: string, messageId?: number) {
        const key = pane ? `${pane.id}:${pane.pid}:${pane.process_pid ?? ""}:${pane.session_uuid}` : "device";
        if (this.previous.get(key) === outcome && outcome !== "sending" && outcome !== "sent" && outcome !== "submitted")
            return;
        this.previous.set(key, outcome);
        if (this.previous.size > 1000)
            this.previous.delete(this.previous.keys().next().value!);
        const event: RuntimeEvent = { event_id: randomUUID(), occurred_at: new Date().toISOString(), pane_id: pane?.id ?? null,
            session_uuid: pane?.session_uuid || null, launch_id: pane?.launch_id || null, outcome, message_id: messageId ?? null };
        this.pending.push({ event, cwd });
        this.pending = this.pending.slice(-500);
        console.log("[runtime-event] " + JSON.stringify(event));
    }
    events(visible: (cwd: string) => boolean): RuntimeEvent[] {
        this.pending = this.pending.filter((row) => !row.cwd || visible(row.cwd));
        return this.pending.map((row) => row.event);
    }
    acknowledge(ids: string[]) {
        const sent = new Set(ids);
        this.pending = this.pending.filter((row) => !sent.has(row.event.event_id));
    }
}
