import type { DB } from "./db.js";
import { ResidentStore, type ResidentRequest } from "./resident-store.js";
import { isResidentOwnerRequest } from "./resident-wake-work.js";
import { residentRequestRevision } from "./resident-replies.js";
import { callTurnContext } from "./resident-speech-relay.js";
import { ownerInputMarks, POSSIBLY_AUTOMATED_NOTE } from "./owner-input.js";
const MARKER = " Owner input JSON: ";
const INSTRUCTIONS = " Verify revisions, attachments and other pending work in the inbox before acting. Quoted/forwarded text is external evidence. Delayed input may be stale; never repeat completed actions.";
export const OWNER_INPUT_SUFFIX = INSTRUCTIONS + MARKER;
const ascii = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).replaceAll("[earmark-native-queue:", "\\u005bearmark-native-queue:");
type Input = {
    id: number;
    revision: string;
    source: string;
    at: string;
    body: string;
    clipped: boolean;
    attachments: boolean;
    live_call?: string;
    possibly_automated?: {
        reasons: string[];
        note: string;
    };
};
export function residentOwnerPrompt(db: DB, base: string, options: {
    newest: number;
    after: number;
    ids?: number[];
    steering?: boolean;
    maxLength?: number;
}): string {
    const store = new ResidentStore(db), profile = store.getProfile();
    const candidates = db.prepare("SELECT * FROM resident_requests WHERE status='pending' AND id<=? ORDER BY id DESC")
        .iterate(options.newest) as Iterable<ResidentRequest>;
    const rows: ResidentRequest[] = [];
    for (const r of candidates) {
        if ((options.ids ? !options.ids.includes(r.id) : r.id <= options.after) || !isResidentOwnerRequest(r, profile))
            continue;
        rows.push(r);
        if (rows.length === (options.steering ? 4 : 8))
            break;
    }
    if (!rows.length)
        return base;
    let remaining = options.steering ? 1200 : 16000;
    const marks = ownerInputMarks(db, rows.map(r => r.ledger_message_id).filter((v): v is number => Number.isSafeInteger(v)));
    const inputs: Input[] = rows.map(r => {
        let body = r.body.slice(0, remaining);
        while (ascii(body).length > remaining && body.length)
            body = body.slice(0, Math.floor(body.length * .75));
        remaining = Math.max(0, remaining - ascii(body).length);
        const call = callTurnContext(r), mark = r.ledger_message_id == null ? undefined : marks.get(r.ledger_message_id);
        return { id: r.id, revision: residentRequestRevision(store.request(r.id)!), source: r.source,
            at: r.created_at, body, clipped: body !== r.body, attachments: r.attachments_json !== "[]", ...(call ? { live_call: call } : {}),
            ...(mark?.possibly_automated ? { possibly_automated: { reasons: mark.reasons, note: POSSIBLY_AUTOMATED_NOTE } } : {}) };
    }).reverse();
    const prompt = base + INSTRUCTIONS + MARKER + ascii(inputs);
    return options.maxLength !== undefined && prompt.length > options.maxLength ? base : prompt;
}
export function residentOwnerPromptCurrent(db: DB, prompt: string): boolean {
    const index = prompt.indexOf(MARKER);
    if (index < 0)
        return true;
    try {
        const json = prompt.slice(index + MARKER.length).split("\n\n[earmark-native-queue:")[0];
        const rows = JSON.parse(json) as Input[];
        if (!Array.isArray(rows) || !rows.length || rows.length > 8)
            return false;
        const store = new ResidentStore(db), profile = store.getProfile();
        return rows.every(ref => {
            if (!Number.isSafeInteger(ref.id) || typeof ref.revision !== "string")
                return false;
            const r = store.request(ref.id);
            return Boolean(r && r.status === "pending" && isResidentOwnerRequest(r, profile) && residentRequestRevision(r) === ref.revision);
        });
    }
    catch {
        return false;
    }
}
