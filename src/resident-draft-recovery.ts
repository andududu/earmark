import { harnessProfileHome } from "./harness-profile.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readCodexComposer, type TmuxRuntime } from "./tmux-runtime.js";
type Checkpoint = {
    file: string;
    dev: number;
    ino: number;
    size: number;
};
type State = {
    id: string;
    identity: string;
    fingerprint: string;
    visible: string;
    observedAt: number;
    phase: "observing" | "clear_intent" | "archived";
    history?: Checkpoint;
    requestedAt?: number;
    archive?: string;
    snapshotFile?: string;
    snapshotSha256?: string;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function syncDirectory(directory: string): void {
    const fd = fs.openSync(directory, "r");
    try {
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
}
function publish(file: string, value: unknown): void {
    const temporary = file + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify(value));
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
        syncDirectory(path.dirname(file));
    }
    catch (error) {
        try {
            fs.unlinkSync(temporary);
        }
        catch { }
        throw error;
    }
}
function checkpoint(file: string): Checkpoint {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o022))
        throw new Error("Native history is unavailable or unsafe.");
    return { file, dev: stat.dev, ino: stat.ino, size: stat.size };
}
function exportedText(point: Checkpoint, uuid: string): string | null {
    const stat = checkpoint(point.file), length = stat.size - point.size;
    if (stat.dev !== point.dev || stat.ino !== point.ino || length < 0 || length > 1024 * 1024)
        throw new Error("Native history changed.");
    if (!length)
        return null;
    const fd = fs.openSync(point.file, "r"), bytes = Buffer.alloc(length);
    try {
        fs.readSync(fd, bytes, 0, length, point.size);
    }
    finally {
        fs.closeSync(fd);
    }
    const matches = bytes.toString("utf8").split("\n").slice(0, -1).flatMap(line => {
        try {
            const row = JSON.parse(line);
            return row.session_id === uuid && typeof row.text === "string" ? [row.text] : [];
        }
        catch {
            return [];
        }
    });
    if (matches.length > 1)
        throw new Error("Native history acknowledgement is ambiguous.");
    return matches[0] ?? null;
}
export class ResidentDraftRecovery {
    reason = "not_observed";
    constructor(private directory: string, private now = Date.now, private historyFile = path.join(harnessProfileHome("codex"), "history.jsonl")) { }
    pending(pane: string, uuid: string): boolean {
        const file = path.join(this.directory, ".resident-state", digest({ pane, session_uuid: uuid }) + ".json");
        if (!fs.existsSync(file))
            return false;
        try {
            const state = JSON.parse(fs.readFileSync(file, "utf8"));
            return state.phase !== "observing";
        }
        catch {
            return true;
        }
    }
    async clearStale(runtime: TmuxRuntime, pane: string, identity: Record<string, unknown>, unchanged: () => boolean, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))): Promise<boolean> {
        this.reason = "unknown_composer";
        const uuid = identity.session_uuid;
        if (typeof uuid !== "string")
            return false;
        const snapshot = readCodexComposer(runtime, pane);
        const identityKey = JSON.stringify({ pane, ...identity });
        const states = path.join(this.directory, ".resident-state");
        fs.mkdirSync(states, { recursive: true, mode: 0o700 });
        const file = path.join(states, digest({ pane, session_uuid: uuid }) + ".json");
        let state: State | null = null;
        if (fs.existsSync(file)) {
            const metadata = fs.lstatSync(file);
            if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) || metadata.size > 200000) {
                this.reason = "invalid_recovery_state";
                return false;
            }
            try {
                state = JSON.parse(fs.readFileSync(file, "utf8"));
            }
            catch {
                this.reason = "invalid_recovery_state";
                return false;
            }
            if (!state || typeof state.id !== "string" || !/^[a-f0-9-]{36}$/.test(state.id) ||
                typeof state.identity !== "string" || typeof state.visible !== "string" || typeof state.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(state.fingerprint) ||
                !Number.isFinite(state.observedAt) || state.observedAt < 0 || !["observing", "clear_intent", "archived"].includes(state.phase)) {
                this.reason = "invalid_recovery_state";
                return false;
            }
        }
        if (state?.phase === "clear_intent") {
            this.reason = "native_clear_unconfirmed";
            if (state.identity !== identityKey || !unchanged()) {
                this.reason = "native_clear_identity_changed";
                return false;
            }
            try {
                if (state.snapshotFile !== undefined) {
                    if (!/^[a-f0-9]{64}\.json$/.test(state.snapshotFile) || !/^[a-f0-9]{64}$/.test(state.snapshotSha256 ?? ""))
                        throw new Error("Invalid preserved composer");
                    const saved = path.join(this.directory, "composer-snapshots", state.snapshotFile), stat = fs.lstatSync(saved);
                    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 2000000)
                        throw new Error("Unsafe preserved composer");
                    const record = JSON.parse(fs.readFileSync(saved, "utf8"));
                    if (record.key !== state.id || digest(record) !== state.snapshotSha256)
                        throw new Error("Preserved composer changed");
                }
                if (!state.history || state.history.file !== this.historyFile ||
                    ![state.history.size, state.history.dev, state.history.ino].every(v => Number.isSafeInteger(v) && v >= 0))
                    return false;
                const text = exportedText(state.history, uuid);
                if (text === null)
                    return false;
                if (text.replace(/\s/g, "") !== state.visible) {
                    this.reason = "native_export_mismatch";
                    return false;
                }
                if (/\[Pasted (?:Content|text)|\[Image #/i.test(text)) {
                    this.reason = "native_export_incomplete";
                    return false;
                }
                const archive = digest({ recovery: state.id }) + ".json";
                const archiveFile = path.join(this.directory, archive);
                if (fs.existsSync(archiveFile)) {
                    const metadata = fs.lstatSync(archiveFile);
                    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 200000 || (metadata.mode & 0o077))
                        throw new Error("Archive conflict");
                    const existing = JSON.parse(fs.readFileSync(archiveFile, "utf8"));
                    if (existing.key !== state.id || existing.text !== text || existing.session_uuid !== uuid)
                        throw new Error("Archive conflict");
                }
                else
                    publish(archiveFile, { ...JSON.parse(state.identity), key: state.id, text,
                        savedAt: new Date(this.now()).toISOString(), source: "codex-native-history", history_file: state.history.file,
                        history_offset: state.history.size, composer_snapshot: state.snapshotFile ?? null,
                        restore: "Restore exact text when idle; this archive does not authorize submitting it." });
                state.phase = "archived";
                state.archive = archive;
                publish(file, state);
            }
            catch {
                this.reason = "native_archive_unavailable";
                return false;
            }
        }
        if (state?.phase === "archived") {
            if (!state.archive || !/^[a-f0-9]{64}\.json$/.test(state.archive)) {
                this.reason = "invalid_recovery_state";
                return false;
            }
            const record = JSON.parse(fs.readFileSync(path.join(this.directory, state.archive), "utf8"));
            if (record.key !== state.id || record.session_uuid !== uuid) {
                this.reason = "invalid_recovery_state";
                return false;
            }
            fs.unlinkSync(file);
            syncDirectory(states);
            this.reason = "recovered";
            return true;
        }
        if (!unchanged()) {
            this.reason = "identity_changed";
            return false;
        }
        if (!snapshot) {
            if (state?.phase === "observing")
                fs.unlinkSync(file);
            return false;
        }
        if (snapshot.empty) {
            this.reason = "empty_composer";
            return false;
        }
        if (snapshot.hidden) {
            this.reason = "lossless_export_unavailable";
            return false;
        }
        const fingerprint = digest({ rows: snapshot.rows, cursorX: snapshot.cursorX,
            cursorRow: snapshot.cursorY - snapshot.start });
        if (!state || state.phase !== "observing" || state.identity !== identityKey || state.fingerprint !== fingerprint) {
            state = { id: randomUUID(), identity: identityKey, fingerprint,
                visible: snapshot.rows.map((row, i) => i ? row : row.slice(2)).join("").replace(/\s/g, ""),
                observedAt: this.now(), phase: "observing" };
            publish(file, state);
            this.reason = "draft_settling";
            return false;
        }
        if (this.now() - state.observedAt < 60000) {
            this.reason = "draft_settling";
            return false;
        }
        await sleep(800);
        const same = () => {
            if (!unchanged())
                return false;
            const current = readCodexComposer(runtime, pane);
            return Boolean(current && !current.empty && !current.hidden && digest({ rows: current.rows,
                cursorX: current.cursorX, cursorRow: current.cursorY - current.start }) === fingerprint && unchanged());
        };
        if (!same()) {
            this.reason = "draft_changed";
            return false;
        }
        try {
            state.history = checkpoint(this.historyFile);
        }
        catch {
            this.reason = "native_history_unavailable";
            return false;
        }
        const preserved = { schemaVersion: 1, key: state.id, identity: JSON.parse(identityKey),
            observedAt: this.now(), position: snapshot.position, rows: snapshot.rows, ansi: snapshot.ansi,
            screen: snapshot.screen, attachment: snapshot.attachment, hidden: snapshot.hidden };
        if (Buffer.byteLength(JSON.stringify(preserved)) > 2000000) {
            this.reason = "composer_preservation_too_large";
            return false;
        }
        try {
            const directory = path.join(this.directory, "composer-snapshots");
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            state.snapshotFile = digest({ recovery: state.id, snapshot: true }) + ".json";
            state.snapshotSha256 = digest(preserved);
            publish(path.join(directory, state.snapshotFile), preserved);
        }
        catch {
            this.reason = "composer_preservation_unavailable";
            return false;
        }
        state.phase = "clear_intent";
        state.requestedAt = this.now();
        publish(file, state);
        if (!same()) {
            state.phase = "observing";
            state.observedAt = this.now();
            publish(file, state);
            this.reason = "draft_changed";
            return false;
        }
        runtime.run(["send-keys", "-t", pane, "C-c"]);
        await sleep(250);
        return this.clearStale(runtime, pane, identity, unchanged, async () => { });
    }
}
