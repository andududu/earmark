import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const failure = () => new Error('Private resident state is unavailable or unsafe. Inspect the local transition before retrying.');
const retry = () => Object.assign(new Error('Private resident state verification is temporarily unavailable; both records were kept.'), { code: 'RESIDENT_STATE_RETRY' });
export const isResidentStateRetryable = error => error?.code === 'RESIDENT_STATE_RETRY';
const uid = () => process.getuid?.();
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
export const defaultResidentStateRoot = () => path.join(fs.realpathSync(os.homedir()), '.earmark', 'resident', 'state');
export function residentStatePaths(cwd, root = defaultResidentStateRoot()) {
    const workspace = fs.realpathSync(cwd);
    const directory = path.join(root, createHash('sha256').update(workspace).digest('hex'));
    return { workspace, root, directory, session: path.join(directory, 'session.json'), handover: path.join(directory, 'handover.json') };
}
function chain(directory, create = false) {
    let current = path.parse(path.resolve(directory)).root;
    const anchors = [];
    for (const part of path.resolve(directory).slice(current.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat && create) {
            try {
                fs.mkdirSync(current, { mode: 0o700 });
            }
            catch (e) {
                if (e.code !== 'EEXIST')
                    throw failure();
            }
            stat = fs.lstatSync(current);
        }
        if (!stat) {
            const e = failure();
            e.code = 'ENOENT';
            throw e;
        }
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw failure();
        anchors.push({ file: current, stat });
    }
    return anchors;
}
const unchanged = anchors => anchors.every(a => { const s = fs.lstatSync(a.file, { throwIfNoEntry: false }); return s?.isDirectory() && !s.isSymbolicLink() && same(a.stat, s); });
export function ensureResidentStateDirectory(paths, create = true) {
    const anchors = chain(paths.directory, create);
    for (const file of [paths.root, paths.directory]) {
        const s = fs.lstatSync(file);
        if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== uid() || (s.mode & 0o077))
            throw failure();
    }
    if (!unchanged(anchors))
        throw failure();
}
export function checkPrivateResidentFile(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid() || (stat.mode & 0o077) || stat.size > 16384))
        throw failure();
    return stat;
}
export function readPrivateResidentRecord(file) {
    const anchors = chain(path.dirname(file));
    const before = checkPrivateResidentFile(file);
    if (!before) {
        const e = failure();
        e.code = 'ENOENT';
        throw e;
    }
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const opened = fs.fstatSync(fd);
        if (!same(before, opened) || opened.nlink !== 1 || opened.uid !== uid() || (opened.mode & 0o077) || opened.size > 16384)
            throw failure();
        const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value) || !unchanged(anchors) || !same(opened, fs.lstatSync(file)))
            throw failure();
        return value;
    }
    catch {
        throw failure();
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
function lock(file) {
    const dir = path.dirname(file), held = file + '.lock', temporary = path.join(dir, '.lock-' + randomUUID());
    const anchors = chain(dir);
    fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
    try {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.linkSync(temporary, held);
                const stat = fs.lstatSync(held);
                return () => { const s = fs.lstatSync(held, { throwIfNoEntry: false }); if (s && same(s, stat))
                    fs.unlinkSync(held); };
            }
            catch (e) {
                if (e.code !== 'EEXIST')
                    throw failure();
                const observed = fs.lstatSync(held, { throwIfNoEntry: false });
                if (!observed)
                    throw retry();
                if (observed.isFile() && observed.uid === uid() && !(observed.mode & 0o077) && observed.nlink === 2)
                    throw retry();
                let before, owner;
                try {
                    before = checkPrivateResidentFile(held);
                    owner = readPrivateResidentRecord(held);
                }
                catch (error) {
                    const now = fs.lstatSync(held, { throwIfNoEntry: false });
                    if (!now || !same(observed, now) || now.isFile() && now.uid === uid() && !(now.mode & 0o077) && now.nlink === 2)
                        throw retry();
                    throw error;
                }
                if (!Number.isSafeInteger(owner.pid) || owner.pid < 1)
                    throw failure();
                try {
                    process.kill(owner.pid, 0);
                }
                catch (e) {
                    if (e.code !== 'ESRCH')
                        throw failure();
                    if (!unchanged(anchors) || !same(before, fs.lstatSync(held)))
                        throw failure();
                    fs.unlinkSync(held);
                    continue;
                }
                throw retry();
            }
        }
        throw failure();
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}
function atomicWrite(file, state, expected, exclusive = false) {
    const dir = path.dirname(file), anchors = chain(dir), temporary = path.join(dir, '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
    let fd;
    try {
        const previous = checkPrivateResidentFile(file);
        if (exclusive && previous)
            throw failure();
        if (expected && (!previous || JSON.stringify(readPrivateResidentRecord(file)) !== JSON.stringify(expected)))
            throw failure();
        fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        fs.writeFileSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        const current = checkPrivateResidentFile(file);
        if (!unchanged(anchors) || Boolean(previous) !== Boolean(current) || previous && !same(previous, current))
            throw failure();
        fs.renameSync(temporary, file);
        const directory = fs.openSync(dir, 'r');
        try {
            fs.fsyncSync(directory);
        }
        finally {
            fs.closeSync(directory);
        }
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
        fs.rmSync(temporary, { force: true });
    }
}
export function writePrivateResidentRecord(file, state, { expected, exclusive = false } = {}) {
    const release = lock(file);
    try {
        atomicWrite(file, state, expected, exclusive);
    }
    finally {
        release();
    }
}
export function readResidentBinding(cwd, expected = {}, root = defaultResidentStateRoot()) {
    const paths = residentStatePaths(cwd, root);
    ensureResidentStateDirectory(paths, false);
    const state = readPrivateResidentRecord(paths.session);
    if (typeof state.session_uuid !== 'string' || typeof state.secret !== 'string' ||
        Object.entries(expected).some(([key, value]) => value !== undefined && state[key] !== value))
        throw failure();
    return state;
}
export async function migrateResidentRecord(paths, kind, verify, { allowed = false, expected = {} } = {}) {
    const destination = paths[kind];
    if (!['session', 'handover'].includes(kind))
        throw failure();
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
        ensureResidentStateDirectory(paths, false);
        const saved = readPrivateResidentRecord(destination);
        if (Object.entries(expected).some(([key, value]) => value !== undefined && saved[key] !== value))
            throw failure();
        const verified = await verify(saved);
        if (!verified || verified.workspace !== paths.workspace || !Number.isSafeInteger(verified.launch_id) || verified.launch_id < 1 ||
            saved.launch_id !== undefined && saved.launch_id !== verified.launch_id || kind === 'session' && (verified.session_uuid !== saved.session_uuid || verified.pane_id !== saved.pane_id))
            throw failure();
        return { migrated: false, state: saved };
    }
    if (!allowed)
        throw new Error('Resident state migration is disabled. Bind this launch or enable the documented one-time workspace transition.');
    const legacy = path.join(paths.workspace, kind === 'session' ? '.resident-session.json' : '.resident-handover.json');
    const saved = readPrivateResidentRecord(legacy);
    if (Object.entries(expected).some(([key, value]) => value !== undefined && saved[key] !== value))
        throw failure();
    ensureResidentStateDirectory(paths);
    const candidate = path.join(paths.directory, '.' + kind + '.candidate-' + randomUUID() + '.json');
    writePrivateResidentRecord(candidate, saved);
    try {
        const verified = await verify(saved);
        if (!verified || kind === 'session' && (verified.session_uuid !== saved.session_uuid || verified.pane_id !== saved.pane_id) || verified.workspace !== paths.workspace || !Number.isSafeInteger(verified.launch_id) || verified.launch_id < 1 ||
            Object.entries(expected).some(([key, value]) => value !== undefined && verified[key] !== value))
            throw failure();
        let release;
        for (let attempt = 0;; attempt++) {
            try {
                release = lock(destination);
                break;
            }
            catch (error) {
                if (!isResidentStateRetryable(error) || attempt >= 20)
                    throw error;
            }
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        try {
            if (JSON.stringify(readPrivateResidentRecord(legacy)) !== JSON.stringify(saved))
                throw failure();
            const present = fs.lstatSync(destination, { throwIfNoEntry: false });
            if (present) {
                const other = readPrivateResidentRecord(destination);
                if (JSON.stringify(other) !== JSON.stringify({ ...saved, launch_id: verified.launch_id }))
                    throw failure();
                return { migrated: false, state: other };
            }
            const state = { ...saved, launch_id: verified.launch_id };
            atomicWrite(destination, state, undefined, true);
            return { migrated: true, state };
        }
        finally {
            release();
        }
    }
    finally {
        fs.rmSync(candidate, { force: true });
    }
}
export async function retireLegacyResidentRecord(paths, kind, verify) {
    ensureResidentStateDirectory(paths, false);
    const destination = readPrivateResidentRecord(paths[kind]);
    const checked = await verify(destination);
    if (!checked || kind === 'session' && (checked.session_uuid !== destination.session_uuid || checked.pane_id !== destination.pane_id) || checked.launch_id !== destination.launch_id || checked.workspace !== paths.workspace)
        throw failure();
    if (JSON.stringify(readPrivateResidentRecord(paths[kind])) !== JSON.stringify(destination))
        throw failure();
    const legacy = path.join(paths.workspace, kind === 'session' ? '.resident-session.json' : '.resident-handover.json');
    const anchors = chain(paths.workspace), before = checkPrivateResidentFile(legacy);
    if (!before)
        return { retired: false };
    const old = readPrivateResidentRecord(legacy);
    for (const [key, value] of Object.entries(old))
        if (JSON.stringify(value) !== JSON.stringify(destination[key]))
            throw failure();
    if (!unchanged(anchors) || !same(before, fs.lstatSync(legacy)))
        throw failure();
    fs.unlinkSync(legacy);
    return { retired: true };
}
export async function verifyResidentBindingWithHub(state, paths, config) {
    let hub;
    try {
        const { enrolledHub } = await import('./enrolled-hub.mjs');
        hub = enrolledHub(config);
        if (!config.hub?.token || typeof state.secret !== 'string' || typeof state.session_uuid !== 'string')
            throw failure();
    }
    catch {
        throw failure();
    }
    let response;
    try {
        response = await fetch(`${hub}/api/v1/ledger/resident/runtime/binding`, { redirect: 'error', signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${config.hub.token}`, 'x-earmark-resident-session': state.session_uuid, 'x-earmark-resident-secret': state.secret } });
    }
    catch {
        throw retry();
    }
    if ([404, 408, 409, 425, 429].includes(response.status) || response.status >= 500)
        throw retry();
    if (!response.ok)
        throw failure();
    let value;
    try {
        value = await response.json();
    }
    catch {
        throw retry();
    }
    try {
        if (!value || value.session_uuid !== state.session_uuid || value.pane_id !== state.pane_id || typeof value.cwd !== 'string' ||
            state.launch_id !== undefined && state.launch_id !== value.launch_id || !Number.isSafeInteger(value.launch_id) || value.launch_id < 1 || fs.realpathSync(value.cwd) !== paths.workspace)
            throw failure();
        return { ...value, workspace: paths.workspace };
    }
    catch {
        throw failure();
    }
}
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const args = process.argv.slice(2);
        if (args[0] !== 'path' || args.length !== 1 && !(args.length === 3 && args[1] === '--workspace' && args[2]))
            throw failure();
        const paths = residentStatePaths(args[2] ?? process.cwd());
        const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.earmark', 'config.json'), 'utf8'));
        if (fs.lstatSync(paths.session, { throwIfNoEntry: false }))
            readResidentBinding(paths.workspace);
        else
            await migrateResidentRecord(paths, 'session', state => verifyResidentBindingWithHub(state, paths, config), { allowed: config.residentState?.allowWorkspaceMigration === true });
        process.stdout.write(paths.session + '\n');
    }
    catch {
        process.stderr.write('Resident state path unavailable. Complete the documented binding or verified migration first.\n');
        process.exitCode = 1;
    }
}
