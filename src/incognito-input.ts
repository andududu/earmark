import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { transcriptFile, UUID, type TmuxRuntime } from "./tmux-runtime.js";
import { transcriptIdle } from "./runtime.js";
import type { TerminalTarget } from "./terminal-hub.js";
export type PrivateInputStatus = "submitted" | "busy" | "unconfirmed" | "changed";
type Receipt = {
    digest: string;
    status: PrivateInputStatus;
    offset: number;
    inode: number | null;
    file: string | null;
    created: number;
};
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
function nativeInput(o: any, harness: string): string | null {
    if (harness === 'codex') {
        if (o.type === 'event_msg' && o.payload?.type === 'user_message')
            return typeof o.payload.message === 'string' ? o.payload.message : null;
        const p = o.payload;
        if (o.type === 'response_item' && p?.type === 'message' && p.role === 'user' && Array.isArray(p.content) && p.content.length === 1 && p.content[0].type === 'input_text')
            return p.content[0].text;
    }
    else if (harness === 'claude-code' && o.type === 'user' && !o.isMeta && !o.isSidechain) {
        const c = o.message?.content;
        if (typeof c === 'string')
            return c;
        if (Array.isArray(c) && c.length === 1 && c[0]?.type === 'text')
            return c[0].text;
    }
    return null;
}
export function privateReceiptFile(cwd: string) { return path.join(path.dirname(cwd), '.control', path.basename(cwd) + '.json'); }
function load(cwd: string): Record<string, Receipt> {
    const p = privateReceiptFile(cwd);
    let fd: number;
    try {
        fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return {};
        throw e;
    }
    try {
        if (fs.fstatSync(fd).size > 16 * 1024 * 1024)
            throw Error('Private receipt store needs maintenance.');
        const d = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!d || Array.isArray(d) || typeof d !== 'object')
            throw Error('Invalid private receipt store.');
        return d;
    }
    finally {
        fs.closeSync(fd);
    }
}
function save(cwd: string, entries: Record<string, Receipt>) {
    const p = privateReceiptFile(cwd), dir = path.dirname(p);
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink())
        throw Error('Invalid private receipt directory.');
    const tmp = p + '.' + randomUUID() + '.tmp', fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(entries));
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
    const folder = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
        fs.fsyncSync(folder);
    }
    finally {
        fs.closeSync(folder);
    }
}
function readTail(file: string, start: number) { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); try {
    const st = fs.fstatSync(fd), b = Buffer.alloc(Math.min(Math.max(0, st.size - start), 1024 * 1024));
    fs.readSync(fd, b, 0, b.length, start);
    return { stat: st, text: b.toString('utf8') };
}
finally {
    fs.closeSync(fd);
} }
function confirmed(receipt: Receipt, harness: string, uuid: string, findFile = transcriptFile): boolean {
    const file = findFile(harness, uuid);
    if (!file)
        return false;
    const { stat, text } = readTail(file, receipt.offset);
    if (receipt.inode !== null && stat.ino !== receipt.inode)
        return false;
    if (receipt.file && receipt.file !== file)
        return false;
    return text.split('\n').slice(0, -1).some(line => { try {
        const s = nativeInput(JSON.parse(line), harness);
        return typeof s === 'string' && digest(s) === receipt.digest;
    }
    catch {
        return false;
    } });
}
export function privateInputStatus(cwd: string, id: string, target: TerminalTarget, findFile = transcriptFile): PrivateInputStatus {
    if (!UUID.test(id))
        throw Error('Invalid private message id.');
    const all = load(cwd), r = all[id];
    if (!r)
        return 'changed';
    if ((r.status === 'unconfirmed' || r.status === 'changed') && confirmed(r, target.harness, target.session_uuid, findFile)) {
        r.status = 'submitted';
        save(cwd, all);
    }
    return r.status;
}
async function submitPrivateInputLocked(runtime: TmuxRuntime, target: TerminalTarget, cwd: string, id: string, text: string, options: {
    sleep?: typeof wait;
    findFile?: typeof transcriptFile;
    authorized?: () => boolean;
    paste?: (text: string) => string;
} = {}): Promise<PrivateInputStatus> {
    if (!UUID.test(id) || typeof text !== 'string' || !text.trim() || text.length > 8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))
        throw Error('Use a plain-text private message (1–8192 characters).');
    const pause = options.sleep ?? wait, findFile = options.findFile ?? transcriptFile;
    let all = load(cwd);
    if (all[id]) {
        if (all[id].digest !== digest(text))
            throw Error('Private message id was reused.');
        return privateInputStatus(cwd, id, target, findFile);
    }
    const matches = runtime.panes(true).filter(p => !p.dead && (target.pid === undefined || p.pid === target.pid) && p.id === target.pane && p.session_uuid === target.session_uuid && p.harness === target.harness && p.session === target.session && p.window === target.window);
    if (matches.length !== 1 || !runtime.idle(target.pane, target.harness))
        return 'busy';
    const pane = matches[0], original = runtime.screen(pane.id), file = findFile(target.harness, target.session_uuid);
    if (file) {
        const st = fs.statSync(file), tail = readTail(file, Math.max(0, st.size - 131072)).text;
        const started = tail.split('\n').some(line => { try {
            const o = JSON.parse(line);
            return nativeInput(o, target.harness) !== null || o.type === 'assistant' || o.payload?.type === 'task_started' || o.payload?.type === 'reasoning';
        }
        catch {
            return false;
        } });
        if (started && !transcriptIdle(tail, target.harness))
            return 'busy';
    }
    const unchanged = () => { const p = runtime.panes(true).find(p => p.id === pane.id); return (!options.authorized || options.authorized()) && !!p && !p.dead && p.pid === pane.pid && p.session_uuid === target.session_uuid && p.harness === target.harness; };
    await pause(250);
    if (!unchanged() || !runtime.idle(pane.id, target.harness) || runtime.screen(pane.id) !== original)
        return 'busy';
    if (/[\n\r]/.test(text) && runtime.run(['display-message', '-p', '-t', pane.id, '#{bracket_paste_flag}']) !== '1')
        return 'busy';
    const stat = file ? fs.statSync(file) : null;
    const receipt: Receipt = { digest: digest(text), status: 'unconfirmed', offset: stat?.size ?? 0, inode: stat?.ino ?? null, file, created: Date.now() };
    all = load(cwd);
    if (all[id])
        return privateInputStatus(cwd, id, target, findFile);
    all[id] = receipt;
    save(cwd, all);
    if (!options.paste)
        throw Error('Private input requires the owner PTY transport.');
    const sent = options.paste(text);
    if (sent !== text) {
        receipt.digest = digest(sent);
        save(cwd, all);
    }
    await pause(800);
    if (!unchanged() || !runtime.composerHoldsPaste(pane.id, sent)) {
        receipt.status = 'changed';
        save(cwd, all);
        return 'changed';
    }
    (runtime.ownerInput ?? runtime.run).call(runtime, ['send-keys', '-t', pane.id, 'Enter']);
    for (let n = 0; n < 20; n++) {
        await pause(250);
        if (confirmed(receipt, target.harness, target.session_uuid, findFile)) {
            receipt.status = 'submitted';
            save(cwd, all);
            return 'submitted';
        }
    }
    return 'unconfirmed';
}
const activeInputs = new Map<string, string>();
export async function submitPrivateInput(...args: Parameters<typeof submitPrivateInputLocked>): Promise<PrivateInputStatus> {
    const [, target, cwd, id] = args, key = `${cwd}:${target.session_uuid}`;
    if (activeInputs.has(key))
        return activeInputs.get(key) === id ? 'unconfirmed' : 'busy';
    activeInputs.set(key, id);
    try {
        return await submitPrivateInputLocked(...args);
    }
    finally {
        activeInputs.delete(key);
    }
}
