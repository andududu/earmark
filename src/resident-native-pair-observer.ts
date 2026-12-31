import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { inspectNativeExecutable } from "./native-runtime-acceptance.js";
import { queueFilePin, queueLsofArgs, queueLsofRows, queuePeerMatches, type QueueProcessGrant, type QueueFilePin, type QueueLsofRow } from "./native-queue-os.js";
import { pairSnapshot, pairFingerprint, pairDigest, pairSha, pairUuid, type PairCheckpoint } from "./resident-native-pair-state.js";
export interface PairBuildArtifact {
    path: string;
    sha256: string;
}
export interface PairNativeScope {
    schemaVersion: 1;
    machine: string;
    sessionUuid: string;
    cwd: string;
    owner: QueueProcessGrant;
    frontend: QueueProcessGrant;
    pane: {
        id: string;
        pid: number;
        tmuxSocket: string;
    };
    socket: {
        requestedPath: string;
        canonicalPath: string;
        requestedPin: QueueFilePin;
        canonicalPin: QueueFilePin;
        parents: {
            path: string;
            realpath: string;
            pin: QueueFilePin;
        }[];
    };
    transcript: {
        path: string;
        dev: string;
        ino: string;
        settingsOffset: number;
    };
    settings: {
        model: string;
        provider: "openai";
        effort: string;
        approval: "never";
        sandbox: "dangerFullAccess";
    };
    hookPolicySha256: string;
}
export interface PairInspectorDiagnostic {
    component: "observer";
    stage: string;
    elapsedMs: number;
}
export interface PairInspectorDeps {
    diagnostic?: (event: PairInspectorDiagnostic) => void;
    run?: (file: string, args: string[]) => string;
    stat?: (file: string) => fs.BigIntStats;
    platform?: string;
    uid?: number;
    pid?: number;
    clientExecutable?: string;
    tmuxBinary?: string;
}
export interface PairOsObservation {
    ownerVerified: boolean;
    frontendVerified: boolean;
    ownerKey: string;
    clientBuildSha256: string;
    boundary: "same-uid-darwin-kernel-peer";
    clientPid: number;
    clientStartedAt: number;
    clientExecutable: {
        realpath: string;
        sha256: string;
        size: number;
    };
    peerEvidenceSha256: string | null;
}
export class PairReceiptConflict extends Error {
    constructor() { super("Native pair receipt content conflict"); }
}
const fixtureFailure = (): never => { throw Error("Native pair identity, scope or evidence unverified"); };
const queueDigest = (v: string | Buffer) => createHash("sha256").update(v).digest("hex"), queueFingerprint = pairFingerprint, canonical = (v: unknown) => pairFingerprint(v), same = (a: unknown, b: unknown) => pairFingerprint(a) === pairFingerprint(b);
const queueUuid = pairUuid;
const exact = (v: any, names: string) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === names.split(',').sort().join(',');
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const safePath = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && !/[\x00-\x1f\x7f]/.test(v) && path.posix.normalize(v) === v;
const decimal = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);
const pin = (p: any) => exact(p, 'dev,ino,uid,mode,size,mtimeNs,ctimeNs') && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(k => decimal(p[k])) && Number.isSafeInteger(p.uid) && p.uid >= 0 && positive(p.mode);
export function validatePairNativeScope(input: PairNativeScope): PairNativeScope {
    const v = pairSnapshot(input);
    if (!exact(v, 'schemaVersion,machine,sessionUuid,cwd,owner,frontend,pane,socket,transcript,settings,hookPolicySha256') || v.schemaVersion !== 1 || typeof v.machine !== 'string' || !/^[-a-z0-9._]{1,80}$/.test(v.machine) || !pairUuid(v.sessionUuid) || !safePath(v.cwd) || !pairSha(v.hookPolicySha256))
        fixtureFailure();
    for (const p of [v.owner, v.frontend]) {
        if (!exact(p, 'pid,uid,startedAtUtc,argvSha256,executable') || !positive(p.pid) || p.pid <= 1 || !Number.isSafeInteger(p.uid) || p.uid < 0 || typeof p.startedAtUtc !== 'string' || !Number.isFinite(Date.parse(p.startedAtUtc + ' UTC')) || !pairSha(p.argvSha256) || !exact(p.executable, 'realpath,sha256,size,pin') || !safePath(p.executable.realpath) || path.basename(p.executable.realpath) !== 'codex' || !pairSha(p.executable.sha256) || !positive(p.executable.size) || !pin(p.executable.pin))
            fixtureFailure();
    }
    if (v.owner.pid === v.frontend.pid || v.owner.uid !== v.frontend.uid || !exact(v.pane, 'id,pid,tmuxSocket') || typeof v.pane.id !== 'string' || !/^%\d+$/.test(v.pane.id) || v.pane.pid !== v.frontend.pid || !safePath(v.pane.tmuxSocket))
        fixtureFailure();
    const s = v.socket;
    if (!exact(s, 'requestedPath,canonicalPath,requestedPin,canonicalPin,parents') || !safePath(s.requestedPath) || /[:?#%]/.test(s.requestedPath) || !safePath(s.canonicalPath) || /[:?#%]/.test(s.canonicalPath) || !pin(s.requestedPin) || !pin(s.canonicalPin) || !Array.isArray(s.parents) || s.parents.length < 1 || s.parents.length > 2 || s.parents.some(p => !exact(p, 'path,realpath,pin') || !safePath(p.path) || !safePath(p.realpath) || !pin(p.pin)))
        fixtureFailure();
    if (!same([...new Set(s.parents.map(p => p.path))].sort(), [...new Set([path.dirname(s.requestedPath), path.dirname(s.canonicalPath)])].sort()))
        fixtureFailure();
    const t = v.transcript;
    if (!exact(t, 'path,dev,ino,settingsOffset') || !safePath(t.path) || !decimal(t.dev) || !decimal(t.ino) || !positive(t.settingsOffset))
        fixtureFailure();
    const c = v.settings;
    if (!exact(c, 'model,provider,effort,approval,sandbox') || typeof c.model !== 'string' || !/^[-a-zA-Z0-9._/]{1,128}$/.test(c.model) || c.provider !== 'openai' || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(c.effort) || c.approval !== 'never' || c.sandbox !== 'dangerFullAccess')
        fixtureFailure();
    return v;
}
export function createPairNativeInspector(lease: PairNativeScope, artifacts: readonly PairBuildArtifact[], deps: PairInspectorDeps = {}) {
    lease = validatePairNativeScope(lease);
    artifacts = pairSnapshot(artifacts);
    if (!artifacts.length || artifacts.length > 256 || artifacts.some(a => !exact(a, 'path,sha256') || !safePath(a.path) || !pairSha(a.sha256)))
        fixtureFailure();
    const run = deps.run ?? ((file: string, args: string[]) => execFileSync(file, args, { encoding: "utf8", timeout: 2000, maxBuffer: 2 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }));
    const stat = deps.stat ?? ((p: string) => fs.statSync(p, { bigint: true })), uid = deps.uid ?? process.getuid?.(), clientPid = deps.pid ?? process.pid, clientExe = fs.realpathSync(deps.clientExecutable ?? process.execPath);
    const lsof = (args: string[]) => queueLsofRows(run('/usr/sbin/lsof', queueLsofArgs(args)));
    const ps = (pid: number, field: string) => run('/bin/ps', ['-p', String(pid), '-o', field + '=']).trim();
    const cached = new Map<string, string>();
    let clientPin: string | undefined;
    const fileHash = (file: string, s: fs.BigIntStats) => { const key = canonical([file, queueFilePin(s)]); if (!cached.has(key))
        cached.set(key, inspectNativeExecutable(file).sha256); return cached.get(key)!; };
    const osProcess = (p: QueueProcessGrant, role: 'owner' | 'frontend', rows: QueueLsofRow[]) => {
        const command = ps(p.pid, 'command'), s = stat(p.executable.realpath), start = ps(p.pid, 'lstart');
        if (Number(ps(p.pid, 'uid')) !== uid || start !== p.startedAtUtc || queueDigest(command) !== p.argvSha256 || !s.isFile() || fs.realpathSync(p.executable.realpath) !== p.executable.realpath || !same(queueFilePin(s), p.executable.pin) || Number(s.size) !== p.executable.size || fileHash(p.executable.realpath, s) !== p.executable.sha256 || s.mtimeNs > BigInt(Date.parse(start + ' UTC')) * 1000000n || s.ctimeNs > BigInt(Date.parse(start + ' UTC')) * 1000000n)
            return false;
        const image = rows.filter(r => r.pid === p.pid && r.fd === 'txt' && r.name === p.executable.realpath);
        if (image.length !== 1 || image[0].inode !== String(s.ino) || !image[0].devno || BigInt(image[0].devno) !== s.dev)
            return false;
        const cwd = rows.filter(r => r.pid === p.pid && r.fd === 'cwd');
        if (cwd.length !== 1 || cwd[0].name !== lease.cwd)
            return false;
        if (role === 'owner')
            return /(?:^|\s)app-server(?:\s|$)/.test(command) && command.includes('unix://' + lease.socket.requestedPath);
        return !!ps(p.pid, 'tty') && !/^[?\-]+$/.test(ps(p.pid, 'tty')) && command.includes('--remote') && command.includes('unix://' + lease.socket.requestedPath) && command.includes(lease.sessionUuid);
    };
    const verifyFiles = () => {
        const s = lease.socket, o = lease.owner;
        if (fs.realpathSync(s.requestedPath) !== s.canonicalPath || fs.realpathSync(s.canonicalPath) !== s.canonicalPath || !same(queueFilePin(fs.lstatSync(s.requestedPath, { bigint: true })), s.requestedPin))
            return false;
        const socket = stat(s.canonicalPath);
        if (!socket.isSocket() || !same(queueFilePin(socket), s.canonicalPin) || socket.uid !== BigInt(o.uid) || (socket.mode & 63n) !== 0n)
            return false;
        for (const p of s.parents) {
            const d = stat(p.path);
            if (!d.isDirectory() || fs.realpathSync(p.path) !== p.realpath || !same({ dev: String(d.dev), ino: String(d.ino), uid: Number(d.uid), mode: Number(d.mode) }, { dev: p.pin.dev, ino: p.pin.ino, uid: p.pin.uid, mode: p.pin.mode }) || d.uid !== BigInt(o.uid) || (d.mode & 63n) !== 0n)
                return false;
        }
        const t = lease.transcript, v = stat(t.path);
        if (!v.isFile() || fs.realpathSync(t.path) !== t.path || String(v.dev) !== t.dev || String(v.ino) !== t.ino || Number(v.uid) !== o.uid)
            return false;
        const started = Date.parse(ps(clientPid, 'lstart') + ' UTC');
        if (!Number.isFinite(started))
            return false;
        for (const a of artifacts) {
            const f = stat(a.path);
            if (!f.isFile() || f.mtimeNs > BigInt(started) * 1000000n || f.ctimeNs > BigInt(started) * 1000000n || f.size > 64n * 1024n * 1024n || fs.realpathSync(a.path) !== a.path || queueDigest(fs.readFileSync(a.path)) !== a.sha256)
                return false;
        }
        return true;
    };
    const inspect = (fd?: number): PairOsObservation => {
        let stage = 'platform-and-file-pins';
        const began = performance.now();
        try {
            if ((deps.platform ?? process.platform) !== 'darwin' || uid !== lease.owner.uid || clientPid === lease.owner.pid || clientPid === lease.frontend.pid || !verifyFiles())
                fixtureFailure();
            stage = 'scoped-process-fds';
            const rows = lsof(['-a', '-p', [lease.owner.pid, lease.frontend.pid, clientPid].join(',')]);
            stage = 'owner-process';
            if (!osProcess(lease.owner, 'owner', rows))
                fixtureFailure();
            stage = 'socket-holders';
            const holders = [...new Set(lsof(['-a', '-U', lease.socket.canonicalPath]).filter(r => r.type === 'unix' && r.name === lease.socket.canonicalPath).map(r => r.pid))];
            if (holders.length !== 1 || holders[0] !== lease.owner.pid)
                fixtureFailure();
            stage = 'transcript-session';
            let metaFd: number | undefined;
            try {
                metaFd = fs.openSync(lease.transcript.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                const st = fs.fstatSync(metaFd, { bigint: true });
                if (String(st.dev) !== lease.transcript.dev || String(st.ino) !== lease.transcript.ino)
                    fixtureFailure();
                const b = Buffer.alloc(65536), n = fs.readSync(metaFd, b, 0, b.length, 0), end = b.subarray(0, n).indexOf(10);
                if (end < 0)
                    fixtureFailure();
                const m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, end)));
                if (m.type !== 'session_meta' || m.payload?.id !== lease.sessionUuid || m.payload?.cwd !== lease.cwd)
                    fixtureFailure();
            }
            finally {
                if (metaFd !== undefined)
                    fs.closeSync(metaFd);
            }
            stage = 'transcript-writers';
            const t = lease.transcript, handles = lsof([t.path]).filter(r => r.type === 'REG' && r.name === t.path && /^\d+$/.test(r.fd) && r.inode === t.ino);
            if (handles.some(r => !['r', 'w', 'u'].includes(r.access ?? '') || !r.devno || BigInt(r.devno) !== BigInt(t.dev)))
                fixtureFailure();
            const writers = [...new Set(handles.filter(r => r.access === 'w' || r.access === 'u').map(r => r.pid))];
            if (writers.length !== 1 || writers[0] !== lease.owner.pid)
                fixtureFailure();
            stage = 'client-process';
            const cs = stat(clientExe), images = rows.filter(r => r.pid === clientPid && r.fd === 'txt' && r.name === clientExe), cstart = ps(clientPid, 'lstart');
            if (!cs.isFile() || images.length !== 1 || images[0].inode !== String(cs.ino) || !images[0].devno || BigInt(images[0].devno) !== cs.dev || Number(ps(clientPid, 'uid')) !== uid || !Number.isFinite(Date.parse(cstart + ' UTC')) || cs.mtimeNs > BigInt(Date.parse(cstart + ' UTC')) * 1000000n || cs.ctimeNs > BigInt(Date.parse(cstart + ' UTC')) * 1000000n)
                fixtureFailure();
            const current = canonical([clientPid, cstart, clientExe, queueFilePin(cs)]);
            if (clientPin && clientPin !== current)
                fixtureFailure();
            clientPin = current;
            stage = 'connected-peer';
            if (fd !== undefined && !queuePeerMatches(rows, clientPid, fd, lease.owner.pid, lease.socket.canonicalPath))
                fixtureFailure();
            stage = 'frontend-and-pane';
            const clientRow = fd === undefined ? null : rows.find(r => r.pid === clientPid && r.fd === String(fd) && r.type === 'unix');
            const peer = clientRow?.name?.slice(2).toLowerCase();
            const peerEvidenceSha256 = clientRow ? queueFingerprint([clientRow, ...rows.filter(r => r.pid === lease.owner.pid && r.type === 'unix' && r.device?.toLowerCase() === peer)]) : null;
            let front = false;
            try {
                const pane = run(deps.tmuxBinary ?? '/opt/homebrew/bin/tmux', ['-S', lease.pane.tmuxSocket, 'display-message', '-p', '-t', lease.pane.id, '#{pane_pid}|#{pane_dead}|#{pane_current_path}']).trim();
                front = osProcess(lease.frontend, 'frontend', rows) && pane === `${lease.frontend.pid}|0|${lease.cwd}` && rows.some(r => r.pid === lease.frontend.pid && /^\d+$/.test(r.fd) && queuePeerMatches(rows, lease.frontend.pid, Number(r.fd), lease.owner.pid, lease.socket.canonicalPath));
            }
            catch {
                front = false;
            }
            stage = 'final-identity';
            if (!verifyFiles() || ps(lease.owner.pid, 'lstart') !== lease.owner.startedAtUtc || ps(clientPid, 'lstart') !== cstart)
                fixtureFailure();
            return { ownerVerified: true, frontendVerified: front, ownerKey: queueFingerprint([lease.machine, lease.sessionUuid, lease.owner, lease.socket, lease.transcript, lease.settings, lease.hookPolicySha256]), clientBuildSha256: fileHash(clientExe, cs), boundary: 'same-uid-darwin-kernel-peer', clientPid, clientStartedAt: Date.parse(cstart + ' UTC'), clientExecutable: { realpath: clientExe, sha256: fileHash(clientExe, cs), size: Number(cs.size) }, peerEvidenceSha256 };
        }
        catch {
            try {
                deps.diagnostic?.({ component: 'observer', stage, elapsedMs: Math.round(performance.now() - began) });
            }
            catch { }
            return fixtureFailure();
        }
    };
    function readWindow(offset: number, max = 1024 * 1024): {
        records: any[];
        end: number;
    } {
        let fd: number | undefined;
        try {
            const t = lease.transcript;
            fd = fs.openSync(t.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const before = fs.fstatSync(fd, { bigint: true });
            if (!before.isFile() || String(before.dev) !== t.dev || String(before.ino) !== t.ino || !Number.isSafeInteger(offset) || offset < 0 || BigInt(offset) > before.size || before.size - BigInt(offset) > BigInt(max))
                fixtureFailure();
            if (offset) {
                const b = Buffer.alloc(1);
                if (fs.readSync(fd, b, 0, 1, offset - 1) !== 1 || b[0] !== 10)
                    fixtureFailure();
            }
            const bytes = Buffer.alloc(Number(before.size) - offset);
            let read = 0;
            while (read < bytes.length) {
                const n = fs.readSync(fd, bytes, read, bytes.length - read, offset + read);
                if (!n)
                    fixtureFailure();
                read += n;
            }
            if (bytes.length && bytes.at(-1) !== 10)
                fixtureFailure();
            const records = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n').filter(Boolean).map(line => JSON.parse(line));
            const after = fs.fstatSync(fd, { bigint: true }), current = stat(t.path);
            if (!same(queueFilePin(before), queueFilePin(after)) || !same(queueFilePin(after), queueFilePin(current)))
                fixtureFailure();
            return { records, end: Number(after.size) };
        }
        catch {
            return fixtureFailure();
        }
        finally {
            if (fd !== undefined)
                fs.closeSync(fd);
        }
    }
    function settings() {
        const { records } = readWindow(lease.transcript.settingsOffset);
        let found = false;
        if (records[0]?.type !== 'event_msg' || records[0]?.payload?.type !== 'thread_settings_applied' || !Number.isFinite(Date.parse(records[0]?.timestamp)) || Date.parse(records[0]?.timestamp) < Date.parse(lease.owner.startedAtUtc + ' UTC'))
            fixtureFailure();
        for (const r of records) {
            if (r.type === 'event_msg' && r.payload?.type === 'thread_settings_applied') {
                const s = r.payload.thread_settings;
                if (!s || s.model !== lease.settings.model || s.model_provider_id !== lease.settings.provider || s.reasoning_effort !== lease.settings.effort || s.approval_policy !== lease.settings.approval || s.permission_profile?.type !== 'disabled' || s.cwd !== lease.cwd)
                    fixtureFailure();
                found = true;
            }
            if (r.type === 'turn_context') {
                const s = r.payload;
                if (s.model !== lease.settings.model || s.effort !== lease.settings.effort || s.approval_policy !== lease.settings.approval || s.sandbox_policy?.type !== 'danger-full-access' || s.cwd !== lease.cwd)
                    fixtureFailure();
            }
        }
        if (!found)
            fixtureFailure();
        return lease.settings;
    }
    function checkpoint(): PairCheckpoint { inspect(); settings(); const { end } = readWindow(lease.transcript.settingsOffset); return { file: lease.transcript.path, dev: lease.transcript.dev, ino: lease.transcript.ino, offset: end, since: Date.now() }; }
    function readSince(cp: PairCheckpoint, clientId: string, prompt: string) {
        if (cp.file !== lease.transcript.path || cp.dev !== lease.transcript.dev || cp.ino !== lease.transcript.ino || !queueUuid(clientId))
            fixtureFailure();
        inspect();
        const selected: any[] = [];
        for (const r of readWindow(cp.offset).records) {
            const p = r.payload;
            if (r.type !== 'event_msg' || !p)
                continue;
            if (p.type === 'task_complete' && (!p.thread_id || p.thread_id === lease.sessionUuid))
                selected.push({ type: 'event_msg', timestamp: r.timestamp, payload: { type: 'task_complete', thread_id: lease.sessionUuid, turn_id: p.turn_id } });
            if (p.type === 'item_completed' && p.thread_id === lease.sessionUuid && p.item?.type === 'UserMessage' && p.item.client_id === clientId) {
                const parts = p.item.content, part = Array.isArray(parts) && parts.length === 1 ? parts[0] : null;
                if (!part || typeof part !== 'object' || Array.isArray(part) || part.type !== 'text' || part.text !== prompt || Object.keys(part).some(k => !['type', 'text', 'text_elements'].includes(k)) || (part.text_elements !== undefined && (!Array.isArray(part.text_elements) || part.text_elements.length !== 0)))
                    throw new PairReceiptConflict();
                selected.push({ type: 'event_msg', timestamp: r.timestamp, payload: { type: 'item_completed', thread_id: lease.sessionUuid, turn_id: p.turn_id, item: { type: 'UserMessage', id: p.item.id, client_id: clientId, content: [{ type: 'text', text: prompt }] } } });
            }
        }
        return selected;
    }
    return { inspect, settings, checkpoint, readSince };
}
