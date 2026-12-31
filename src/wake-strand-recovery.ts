import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isHeartbeatInput } from "./heartbeat-input.js";
import { codexSplitPaste, type Pane, type TmuxRuntime } from "./tmux-runtime.js";
import type { DB } from "./db.js";
export type StrandedWake = {
    wakeId: string;
    prompt: string;
    since: string;
    source: "tracker" | "request" | "wake" | "resident";
    transcript?: {
        offset: number;
        inode: number;
        device: number;
    };
};
export type StrandOutcome = "recovered" | "kept" | "claimed" | "failed";
const STRAND_HARNESSES = ["claude-code", "codex", "antigravity"];
const WAKE_MARKERS = ["Earmark addressed wake:", "Earmark heartbeat:"];
const FROM_BYTES = 16 * 1024 * 1024, TAIL_BYTES = 4 * 1024 * 1024;
export function submittedSince(file: string, harness: string, prompt: string, since: string, from?: {
    offset: number;
    inode: number;
    device: number;
}): boolean {
    const after = Date.parse(since);
    if (!Number.isFinite(after))
        return true;
    try {
        const stat = fs.statSync(file);
        let start: number;
        if (from) {
            if (stat.ino !== from.inode || stat.dev !== from.device || stat.size < from.offset || stat.size - from.offset > FROM_BYTES)
                return true;
            start = from.offset;
        }
        else
            start = Math.max(0, stat.size - TAIL_BYTES);
        const tail = !from && start > 0, length = stat.size - start, buffer = Buffer.alloc(length), fd = fs.openSync(file, "r");
        let read: number;
        try {
            read = fs.readSync(fd, buffer, 0, length, start);
        }
        finally {
            fs.closeSync(fd);
        }
        if (read !== length)
            return true;
        const records = buffer.toString("utf8").split("\n").slice(tail ? 1 : 0).flatMap(line => { try {
            return [JSON.parse(line)];
        }
        catch {
            return [];
        } });
        if (tail) {
            const first = records.find(o => Number.isFinite(Date.parse(o?.timestamp)));
            if (!first || Date.parse(first.timestamp) > after)
                return true;
        }
        return records.some(o => (!Number.isFinite(Date.parse(o?.timestamp)) || Date.parse(o.timestamp) >= after) && isHeartbeatInput(o, harness, prompt));
    }
    catch {
        return true;
    }
}
export async function recoverStrandedWake(runtime: TmuxRuntime, pane: Pane, stranded: StrandedWake, options: {
    transcript: string;
    same: () => boolean;
    directory: string;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    empty?: () => boolean;
    why?: (reason: string) => void;
}): Promise<StrandOutcome> {
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const now = options.now ?? Date.now, empty = options.empty ?? (() => runtime.idle(pane.id, pane.harness));
    const kept = (reason: string): StrandOutcome => { options.why?.(reason); return "kept"; };
    const archive = path.join(options.directory, createHash("sha256").update(`stranded-wake:${stranded.wakeId}`).digest("hex") + ".json");
    if (fs.existsSync(archive))
        return "claimed";
    if (!STRAND_HARNESSES.includes(pane.harness))
        return kept(`harness ${pane.harness} is not recoverable`);
    if (!/^[\x20-\x7e]+$/.test(stranded.prompt))
        return kept("the prompt is not printable ASCII");
    const marker = stranded.prompt.slice(0, stranded.prompt.indexOf(":") + 1), agy = pane.harness === "antigravity";
    let notOwned = "", keys = 0, split: {
        placeholder: number;
        tail: number;
    } | null = null;
    const owned = (): number => {
        keys = 0;
        split = null;
        if (!options.same()) {
            notOwned = "the pane, session or transcript changed, or the agent is not idle";
            return 0;
        }
        if (pane.harness === "codex") {
            const read = codexSplitPaste(runtime, pane.id, stranded.prompt);
            if (read?.complete) {
                split = { placeholder: read.placeholder, tail: read.tail };
                keys = read.tail + 1;
                return stranded.prompt.length;
            }
            if (read) {
                notOwned = `the composer holds Codex's paste placeholder for the first ${read.placeholder} characters but only ${read.drawn} of the remaining ${read.tail}`;
                return 0;
            }
        }
        if (agy ? runtime.composerContains(pane.id, stranded.prompt, pane.harness) : runtime.composerContains(pane.id, stranded.prompt)) {
            keys = stranded.prompt.length;
            return keys;
        }
        let state = "";
        try {
            runtime.composerState(pane.id, stranded.prompt, { why: r => { state = r; }, ...(agy ? { harness: pane.harness } : {}) });
        }
        catch {
            state = "composer read failed";
        }
        notOwned = `the composer is not exactly this prompt (${state || "a strict prefix only"})`;
        if (agy || !WAKE_MARKERS.includes(marker))
            return 0;
        const drawn = runtime.composerOwnPrefix(pane.id, stranded.prompt);
        keys = drawn !== null && drawn >= marker.length ? drawn : 0;
        return keys;
    };
    const typed = owned(), typedKeys = keys, typedSplit = JSON.stringify(split);
    if (!typed)
        return kept(notOwned);
    const fragment = stranded.prompt.slice(0, typed);
    if (submittedSince(options.transcript, pane.harness, stranded.prompt, stranded.since, stranded.transcript) ||
        (fragment !== stranded.prompt && submittedSince(options.transcript, pane.harness, fragment, stranded.since, stranded.transcript)))
        return kept("the transcript may show it submitted since the wake began (or its checkpoint could not be read)");
    const screen = runtime.screen(pane.id);
    await sleep(800);
    const still = () => owned() === typed && keys === typedKeys && JSON.stringify(split) === typedSplit && runtime.screen(pane.id) === screen;
    if (!still())
        return kept("the composer or screen changed within 800 ms");
    fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
    let fd: number;
    try {
        fd = fs.openSync(archive, "wx", 0o600);
    }
    catch {
        return "claimed";
    }
    try {
        fs.writeFileSync(fd, JSON.stringify({ kind: "stranded_wake", source: stranded.source, wake_id: stranded.wakeId, pane: pane.id,
            session_uuid: pane.session_uuid, launch_id: pane.launch_id ?? null, text: fragment,
            ...(typed < stranded.prompt.length ? { partial: true } : {}), ...(split ? { codex_split: split } : {}), savedAt: new Date(now()).toISOString() }));
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    const dir = fs.openSync(options.directory, "r");
    try {
        fs.fsyncSync(dir);
    }
    finally {
        fs.closeSync(dir);
    }
    if (!still()) {
        try {
            fs.unlinkSync(archive);
        }
        catch { }
        return kept("the composer or screen changed while the claim was written");
    }
    runtime.run(["send-keys", "-t", pane.id, "-N", String(typedKeys), "BSpace"]);
    for (let i = 0; i < 20; i++) {
        await sleep(250);
        if (empty())
            return "recovered";
    }
    return "failed";
}
export function requestedStrandEvidence(rows: Array<Record<string, any>>, prompt: string, now = Date.now()): StrandedWake | null {
    const wakeId = rows[0]?.wake_id;
    if (!rows.length || typeof wakeId !== "string" || rows.some(r => r?.wake_id !== wakeId || r.status !== "unconfirmed" || r.reason !== "changed" ||
        r.pane_id !== rows[0].pane_id || r.session_uuid !== rows[0].session_uuid || r.harness !== rows[0].harness || !STRAND_HARNESSES.includes(r.harness) || typeof r.attempted_at !== "string"))
        return null;
    const since = rows.map(r => r.attempted_at as string).sort()[0];
    if (!(now - Date.parse(since) <= 48 * 3600000))
        return null;
    return { wakeId, prompt, since, source: "request" };
}
export const WAKE_ROW_SETTLED_MS = 10 * 60000;
export function wakeRowStrandEvidence(row: Record<string, any> | undefined, later: number, requests: Array<Record<string, any>>, prompt: string, now = Date.now()): StrandedWake | null {
    if (!row || typeof row.wake_id !== "string" || later !== 0 || row.status !== "unconfirmed" || row.submitted_at != null ||
        !STRAND_HARNESSES.includes(row.harness) || typeof row.started_at !== "string")
        return null;
    const age = now - Date.parse(row.started_at);
    if (!(age >= WAKE_ROW_SETTLED_MS && age <= 48 * 3600000))
        return null;
    if (requests.some(r => r?.wake_id !== row.wake_id || r.status !== "unconfirmed" || r.reason !== "changed" ||
        r.pane_id !== row.pane_id || r.session_uuid !== row.session_uuid))
        return null;
    return { wakeId: row.wake_id, prompt, since: row.started_at, source: "wake" };
}
export function hubWakeRows(db: DB, machine: string, wakeId: string) {
    const row = db.prepare("SELECT * FROM runtime_wakes WHERE lower(machine)=lower(?) AND wake_id=?").get(machine, wakeId) as Record<string, any> | undefined;
    const later = row ? (db.prepare("SELECT COUNT(*) n FROM runtime_wakes WHERE machine=? AND pane_id=? AND wake_id!=? AND started_at>=?")
        .get(row.machine, row.pane_id, row.wake_id, row.started_at) as {
        n: number;
    }).n : 0;
    const requests = db.prepare("SELECT * FROM wake_requests WHERE lower(machine)=lower(?) AND wake_id=?").all(machine, wakeId) as Array<Record<string, any>>;
    return { row, later, requests };
}
