import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { pairFingerprint, pairSnapshot } from "./resident-native-pair-state.js";
import type { PairBuildArtifact } from "./resident-native-pair-observer.js";
const LOCAL = Object.freeze(['ledger', 'launch', 'native-queue-os', 'native-queue-observation', 'native-runtime-acceptance', 'resident-native-pair-build', 'resident-native-pair-observer', 'resident-native-pair-transport', 'resident-native-pair-state', 'resident-native-pair-acceptance', 'resident-native-pair-fixture', 'resident-native-pair-fixture-store', 'resident-native-pair-runtime', 'resident-pair-prompt', 'resident-input-state', 'resident-runtime', 'resident-watchdog', 'resident-wake-work', 'resident-store', 'resident-replies', 'resident-guest', 'guest-policy', 'tmux-runtime', 'heartbeat-input', 'resident-steering', 'resident-api', 'resident-wake', 'resident-native-queue', 'resident-native-runtime', 'resident-native-canary', 'resident-native-canary-api', 'resident-draft-recovery', 'inbox-offers', 'ignore', 'session-process', 'bin', 'config']);
const OBSERVER = new Set(['native-queue-os', 'native-runtime-acceptance', 'resident-native-pair-build', 'resident-native-pair-observer', 'resident-native-pair-state', 'resident-input-state']);
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MANIFEST_CAP = 256;
export const PAIR_BUILD_DORMANT_REASON = 'Managed native and pair voice are dormant: the pair-build manifest cap (' + MANIFEST_CAP + ') is exceeded by the LOCAL import closure; it must be fixed before re-enabling.';
export class PairBuildDormant extends Error {
    constructor(readonly rows: number) { super(PAIR_BUILD_DORMANT_REASON + ' (' + rows + ' files)'); }
}
let fits: boolean | undefined;
export function pairBuildWithinBound(): boolean {
    if (fits === undefined) {
        try {
            catalog();
            fits = true;
        }
        catch (error) {
            if (error instanceof PairBuildDormant)
                fits = false;
            else
                throw error;
        }
    }
    return fits;
}
function catalog(): {
    label: string;
    path: string;
    observer: boolean;
}[] {
    const own = fileURLToPath(import.meta.url);
    if (path.extname(own) !== '.js')
        throw Error('Native pair requires a frozen compiled build');
    const dir = path.dirname(own), rows: {
        label: string;
        path: string;
        observer: boolean;
    }[] = [], localSeen = new Set<string>();
    const addLocal = (file: string) => {
        file = fs.realpathSync(file);
        if (localSeen.has(file))
            return;
        if (!file.startsWith(dir + '/') || path.extname(file) !== '.js')
            throw Error('Native pair local import escaped compiled build');
        localSeen.add(file);
        const name = path.basename(file, '.js');
        rows.push({ label: 'adapter/' + path.relative(dir, file), path: file, observer: OBSERVER.has(name) });
        const source = fs.readFileSync(file, 'utf8'), pattern = /(?:from\s*|import\s*\(\s*|import\s*)["'](\.{1,2}\/[^"']+\.js)["']/g;
        for (const match of source.matchAll(pattern))
            addLocal(path.resolve(path.dirname(file), match[1]));
    };
    LOCAL.forEach(name => addLocal(path.join(dir, name + '.js')));
    const require = createRequire(import.meta.url);
    const wsEntry = require.resolve('ws'), sqlEntry = require.resolve('better-sqlite3'), sqlRoot = path.dirname(path.dirname(sqlEntry));
    require(wsEntry);
    require(sqlEntry);
    const sqliteRequire = createRequire(sqlEntry), bindingsEntry = sqliteRequire.resolve('bindings');
    sqliteRequire(bindingsEntry)({ bindings: 'better_sqlite3.node', module_root: sqlRoot });
    const seen = new Set<string>();
    const addModule = (module: NodeJS.Module | undefined) => { if (!module || !module.filename || !path.isAbsolute(module.filename))
        return; const file = fs.realpathSync(module.filename); if (seen.has(file))
        return; seen.add(file); rows.push({ label: 'runtime/' + file, path: file, observer: false }); module.children.forEach(addModule); };
    addModule(require.cache[wsEntry]);
    addModule(require.cache[sqlEntry]);
    addModule(require.cache[bindingsEntry]);
    for (const file of ['package.json', 'pnpm-lock.yaml'])
        rows.push({ label: 'package/' + file, path: path.join(dir, '..', file), observer: false });
    if (rows.length > MANIFEST_CAP)
        throw new PairBuildDormant(rows.length);
    return rows.map(r => ({ ...r, path: fs.realpathSync(r.path) })).sort((a, b) => a.label.localeCompare(b.label));
}
export function inspectPairBuildArtifacts(): Readonly<{
    artifacts: PairBuildArtifact[];
    adapterBuildSha256: string;
    observerBuildSha256: string;
}> {
    const rows = catalog().map(r => { const st = fs.statSync(r.path); if (!st.isFile() || st.size > 64 * 1024 * 1024)
        throw Error('Native pair build file unverified'); return { ...r, sha256: digest(fs.readFileSync(r.path)) }; });
    return pairSnapshot({ artifacts: rows.map(({ path, sha256 }) => ({ path, sha256 })), adapterBuildSha256: pairFingerprint(rows.map(r => [r.label, r.sha256])), observerBuildSha256: pairFingerprint(rows.filter(r => r.observer).map(r => [r.label, r.sha256])) });
}
export function verifyPairBuildArtifacts(input: readonly PairBuildArtifact[]) {
    const approved = pairSnapshot(input), actual = inspectPairBuildArtifacts();
    if (approved.length !== actual.artifacts.length || new Set(approved.map(a => a.path)).size !== approved.length || actual.artifacts.some(a => !approved.some(v => v.path === a.path && v.sha256 === a.sha256)))
        throw Error('Native pair build does not match approved manifest');
    return actual;
}
