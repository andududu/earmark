import { editableInPlace, preserveSource } from "./markdownPreserve";
export const SAVE_IDLE_MS = 2500;
export type LiveRecord = {
    path: string;
    head: string;
    original: string;
    version: string;
    baseline: string;
};
export function splitTitle(body: string): {
    head: string;
    rest: string;
} {
    const head = /^# [^\n]*\r?\n/.exec(body)?.[0] ?? "";
    return { head, rest: body.slice(head.length) };
}
export type SaveRequest = {
    path: string;
    body: string;
    base_version: string;
    summary: string;
};
export const SUMMARY = "Edited in the wiki";
export function saveRequest(record: LiveRecord, current: string): SaveRequest | null {
    const rest = preserveSource(record.original, record.baseline, current);
    return rest === record.original ? null : { path: record.path, body: record.head + rest, base_version: record.version, summary: SUMMARY };
}
export type AfterSave = {
    kind: "stored";
    record: LiveRecord;
} | {
    kind: "merged";
    reload: string;
    version: string;
};
export function afterSave(record: LiveRecord, request: SaveRequest, sentFrom: string, result: {
    body: string;
    version: string;
}): AfterSave {
    const rest = request.body.slice(record.head.length);
    if (result.body === request.body && editableInPlace(rest, sentFrom))
        return { kind: "stored", record: { ...record, original: rest, version: result.version, baseline: sentFrom } };
    return { kind: "merged", reload: result.body, version: result.version };
}
