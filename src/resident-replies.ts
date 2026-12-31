import { createHash } from "node:crypto";
import type { ResidentRequest } from "./resident-store.js";
export const PROGRESS_FILE_ERROR = "Progress updates are text only. To send Owner a file in Earmark while the request stays open, use POST /api/v1/ledger/agent-files. " +
    "You can also attach it to the final reply or a follow-up after replying.";
export function residentRequestRevision(request: ResidentRequest): string {
    const { status, reply_hash, answered_at, attachments, ...original } = request;
    return createHash("sha256").update(JSON.stringify(original)).digest("hex");
}
export function coalescedReplyInput(requests: unknown, body: unknown) {
    if (!Array.isArray(requests) || requests.length < 2 || requests.length > 50 ||
        typeof body !== "string" || !body.trim() || Array.from(body).length > 4000)
        throw new Error("Supply 2–50 request snapshots and one reply of up to 4000 characters.");
    const refs = requests.map(row => {
        if (!row || typeof row !== "object" || !Number.isSafeInteger(row.id) || row.id < 1 ||
            typeof row.revision !== "string" || !/^[a-f0-9]{64}$/.test(row.revision))
            throw new Error("Each request needs its ID and the revision returned by the resident inbox.");
        return { id: row.id as number, revision: row.revision as string };
    }).sort((a, b) => a.id - b.id);
    if (new Set(refs.map(row => row.id)).size !== refs.length)
        throw new Error("Request IDs must be distinct.");
    return { requests: refs, body };
}
