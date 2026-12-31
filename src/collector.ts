import { harnessProfileHome } from "./harness-profile.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Statement } from "better-sqlite3";
import type { DB } from "./db.js";
import { parseClaudeCodeLines } from "./sources/claude-code.js";

import { type CodexFileState, codexThreadName, initialCodexState, parseCodexLines } from "./sources/codex.js";
import { collectOpencode } from "./sources/opencode.js";
import { parseAntigravityLines } from "./sources/antigravity.js";
import { ANTIGRAVITY_ROOT, antigravityConversation, antigravityTitle, antigravityWorkspaces, discoverAntigravityTranscripts, type AntigravityWorkspace, type AntigravityWorkspaceCache } from "./sources/antigravity-files.js";
import { redactConversationText } from "./conversation-normalize.js";
import { collectOpenclaw, discoverDbs as discoverOpenclawDbs } from "./sources/openclaw.js";
import { mapSessionsToPanes } from "./tmux-map.js";
import { harnessRoots } from "./tmux-runtime.js";
import { normalizeRemote } from "./remote.js";
import { VERSION } from "./version.js";
import { stagedClaudeCopies } from "./claude-copy-staging.js";
import { ignoredFolders, incognitoPath, purgeExcludedDerivedHistory, withinLocalFolder as withinFolder } from "./ignore.js";
import { INCOGNITO_ROOT } from "./incognito.js";
import { activeExclusionFolders, claimConversationRefresh, exclusionPaths, mirrorConversationRefresh, normalizeObservedPath, observeCanonicalPath, policyDigest, nextPolicyObservationSequence, policyRotationCursor, policyRevision, recordPolicyPathEvidence, setPolicyRotationCursor, validPolicyRevision, MAX_POLICY_PATHS, POLICY_FRESHNESS_MS, type CanonicalPathObservation, type PathResolver, type PolicyPathPage, type PolicyRevision, type SessionPathEvidence } from "./path-evidence.js";
import { ConversationReader, type ConversationReadResult } from "./conversation-reader.js";
import { TAIL_MAX, type EarmarkConfig, type HarnessState, type IngestBatch, type MachineInfo, type SessionMeta, type UsageEvent } from "./types.js";
const OPENCODE_DB_PATH = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
export type Sink = (batch: IngestBatch) => Promise<void>;
interface FileCursor {
    inode: number | null;
    offset: number;
    stateJson: string | null;
}
interface UsageSourcePin {
    identity: string;
    inode: number;
    size: number;
    mtime: string;
    ctime: string;
    offset: number;
    prefixLength: number;
    prefixSha256: string;
    tailOffset: number;
    tailLength: number;
    tailSha256: string;
    generation?: string;
}
export interface CollectorOptions {
    sourceRoots?: {
        claudeCode?: string;
        codex?: string;
        antigravity?: string;
    };
    pathResolver?: PathResolver;
    mapPanes?: typeof mapSessionsToPanes;
    catchUp?: Partial<typeof CATCH_UP>;
    log?: (line: string) => void;
}
export const CATCH_UP = { minBehindBytes: 32 * 1024 * 1024, passBudgetMs: 2000, maxRounds: 64,
    logBehindBytes: 50 * 1024 * 1024, logEveryMs: 5 * 60000 };
export async function runCollection(make: () => Collector, intervalMs = 15000, signal?: AbortSignal, log: (line: string) => void = console.error): Promise<void> {
    while (!signal?.aborted) {
        try {
            await make().runLoop(intervalMs, signal);
            return;
        }
        catch (error) {
            log(`earmark: collection pass failed and counts as undelivered; retrying from the saved cursors: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(intervalMs, signal);
    }
}
export class Collector {
    private usageReader = new ConversationReader();
    private roots: {
        claudeCode: string | null;
        codex: string;
        antigravity: string;
    };
    
    private agyWorkspaceCache: AntigravityWorkspaceCache = { history: null, logs: new Map() };
    private mapPanes: typeof mapSessionsToPanes;
    private archive: {
        pass(files: string[], snapshotEnds?: ReadonlyMap<string, number>): Promise<number>;
        refresh(sessionKeys: readonly string[]): number;
        readonly hasBacklog: boolean;
        readonly progress: number;
    } | null = null;
    private usageProgress = 0;
    private usageBacklog = false;
    private nextFile = 0;
    private activePartial = new Set<string>();
    private usageObservations = new Map<string, {
        scanned: number;
        identity: string;
        size: number;
        mtime: string;
        ctime: string;
    }>();
    private catchUp: typeof CATCH_UP;
    private log: (line: string) => void;
    private lastRead = { backlog: false, behind: 0, size: 0 };
    private catchUpLogged = new Map<string, number>();
    get hasBacklog(): boolean { return this.usageBacklog || this.cfg.conversation?.enabled === true && Boolean(this.archive?.hasBacklog); }
    get progress(): number { return this.usageProgress + (this.cfg.conversation?.enabled === true ? this.archive?.progress ?? 0 : 0); }
    private gitRemoteCache = new Map<string, string | null>();
    private pathResolver: PathResolver;
    private canonicalCache = new Map<string, CanonicalPathObservation>();
    private shippedPolicyPaths = "";
    private sessionCache = new Map<string, SessionMeta>();
    private fileSessions = new Map<string, Set<string>>();
    private machineInfo: MachineInfo = gatherMachineInfo();
    private opencodeDbMtime = 0;
    private codexRateLimits: [
        string,
        any
    ] | null = null;
    private codexRateLimitsShippedTs: string | null = null;
    private statements = new Map<string, Statement<unknown[]>>();
    private prepared(sql: string): Statement<unknown[]> {
        let statement = this.statements.get(sql);
        if (!statement)
            this.statements.set(sql, statement = this.db.prepare(sql));
        return statement;
    }
    constructor(private db: DB, private cfg: EarmarkConfig, private sink: Sink, options: CollectorOptions = {}) {
        this.roots = { claudeCode: options.sourceRoots?.claudeCode ?? null, codex: options.sourceRoots?.codex ?? path.join(harnessProfileHome("codex"), "sessions"),
            antigravity: options.sourceRoots?.antigravity ?? ANTIGRAVITY_ROOT };
        
        this.pathResolver = options.pathResolver ?? fs;
        this.mapPanes = options.mapPanes ?? mapSessionsToPanes;
        this.catchUp = { ...CATCH_UP, ...options.catchUp };
        this.log = options.log ?? ((line) => console.error(line));
        this.db.exec("CREATE TABLE IF NOT EXISTS cursors (file TEXT PRIMARY KEY, inode INTEGER, offset INTEGER NOT NULL DEFAULT 0, state_json TEXT, updated_at TEXT)");
        try {
            this.db.exec("ALTER TABLE cursors ADD COLUMN state_json TEXT");
        }
        catch {
        }
        this.db.exec(`CREATE TABLE IF NOT EXISTS usage_source_pins(file TEXT PRIMARY KEY, descriptor TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_source_gaps(file TEXT NOT NULL,generation TEXT NOT NULL,
        start INTEGER NOT NULL,end INTEGER NOT NULL,coverage TEXT NOT NULL,sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY(file,generation,start,end));`);
    }
    discover(): string[] {
        const files: string[] = [];
        if (this.cfg.sources.claudeCode) {
            const given = this.roots.claudeCode, roots = given ? [given] : harnessRoots("claude-code").map((r) => r.root);
            const placed = stagedClaudeCopies(given ? path.dirname(path.dirname(given)) : os.homedir());
            files.push(...roots.flatMap((root) => glob(root, /\.jsonl$/)).filter((file) => !placed.has(file)));
        }
        if (this.cfg.sources.codex) {
            files.push(...glob(this.roots.codex, /\.jsonl$/));
            
        }
        if (this.cfg.sources.antigravity === true) {
            const workspaces = this.antigravityWorkspaces();
            files.push(...discoverAntigravityTranscripts(this.roots.antigravity)
                .filter((file) => workspaces.has(antigravityConversation(this.roots.antigravity, file) ?? "")));
        }
        const selected = this.cfg.sources.files;
        if (selected === undefined)
            return files;
        if (!Array.isArray(selected) || selected.some(file => typeof file !== "string" || !path.isAbsolute(file)))
            throw new Error("sources.files must be a list of absolute native transcript paths; no transcripts were collected.");
        const allowed = new Set(selected.map(file => path.normalize(file)));
        return files.filter(file => allowed.has(path.normalize(file)));
    }
    private antigravityWorkspaces(): Map<string, AntigravityWorkspace> {
        return antigravityWorkspaces(this.roots.antigravity, this.agyWorkspaceCache);
    }
    private antigravityFile(file: string): string | null {
        return this.cfg.sources.antigravity === true ? antigravityConversation(this.roots.antigravity, file) : null;
    }
    async pass(): Promise<number> {
        if (!await this.refreshCollectionPolicy())
            return 0;
        const shipped = await this.collectFiles(this.discover());
        await this.shipSubagentLinks();
        return shipped;
    }
    private async shipSubagentLinks(limit = 200): Promise<void> {
        this.db.exec("CREATE TABLE IF NOT EXISTS codex_subagent_links_shipped (file TEXT PRIMARY KEY)");
        const rows = this.db.prepare(`SELECT file, state_json FROM cursors c
      WHERE NOT EXISTS (SELECT 1 FROM codex_subagent_links_shipped s WHERE s.file=c.file)
      AND NOT EXISTS (SELECT 1 FROM ignored_files i WHERE i.file=c.file)
      ORDER BY c.file LIMIT ?`).all(limit) as {
            file: string;
            state_json: string | null;
        }[];
        if (!rows.length)
            return;
        const done: string[] = [], sessions: SessionMeta[] = [];
        for (const row of rows) {
            done.push(row.file);
            if (!row.state_json)
                continue;
            let state: CodexFileState;
            try {
                state = JSON.parse(row.state_json);
            }
            catch {
                continue;
            }
            if (!state?.session || typeof state.ownUuid !== "string" || state.session.harness !== "codex")
                continue;
            const saved = state.session;
            const meta: SessionMeta = { sessionKey: saved.sessionKey, harness: "codex", sessionUuid: saved.sessionUuid, subagentUuid: state.ownUuid,
                cwd: null, ownCwd: typeof saved.ownCwd === "string" ? saved.ownCwd : null, gitRemote: null, gitBranch: null, title: null, firstPrompt: null,
                promptSamples: [], prompts: [], tail: [], startedAt: null, lastAt: null, modelMain: null };
            if (!this.excluded(meta))
                sessions.push(meta);
        }
        if (sessions.length)
            try {
                await this.ship({ machineName: this.cfg.machineName, events: [], sessions });
            }
            catch {
                return;
            }
        const mark = this.db.prepare("INSERT OR IGNORE INTO codex_subagent_links_shipped(file) VALUES (?)");
        this.db.transaction(() => { for (const file of done)
            mark.run(file); })();
    }
    async backfill(): Promise<number> {
        if (!await this.refreshCollectionPolicy())
            return 0;
        const files = this.discover(), snapshotEnds = new Map<string, number>();
        for (const file of files) {
            try {
                snapshotEnds.set(file, fs.lstatSync(file).size);
            }
            catch {
                snapshotEnds.set(file, 0);
            }
        }
        let count = 0, stalled = 0;
        const sweepPasses = Math.max(1, Math.ceil(files.length / 16)) + 1;
        do {
            const before = this.progress;
            count += await this.collectFiles(files, snapshotEnds);
            stalled = this.progress > before ? 0 : stalled + 1;
        } while (this.hasBacklog && stalled < sweepPasses);
        return count;
    }
    private async collectFiles(files: string[], snapshotEnds?: ReadonlyMap<string, number>): Promise<number> {
        this.canonicalCache.clear();
        this.observePolicy();
        if (this.cfg.conversation?.enabled === true) {
            if (!this.archive) {
                const { ConversationArchiveCollector } = await import("./conversation-collector.js");
                this.archive = new ConversationArchiveCollector(this.db, this.cfg, this.sink, s => this.excluded(s), s => this.pathEvidence(s));
            }
            const archive = this.archive;
            const reread = claimConversationRefresh(this.db, this.cfg.machineName, 4);
            if (reread.length)
                archive.refresh(reread);
            await archive.pass(files.filter((file) => this.antigravityFile(file) === null), snapshotEnds);
        }
        let shipped = 0;
        const candidates = files.filter(file => this.pendingUsage(file, snapshotEnds?.get(file)));
        const wanted = new Set(candidates);
        for (const file of this.activePartial)
            if (!wanted.has(file))
                this.activePartial.delete(file);
        const cohort = [...this.activePartial].slice(0, 16), selected = new Set(cohort);
        const start = candidates.length ? this.nextFile % candidates.length : 0;
        for (let n = 0; n < candidates.length && cohort.length < 16; n++) {
            const index = (start + n) % candidates.length, file = candidates[index];
            this.nextFile = (index + 1) % candidates.length;
            if (!selected.has(file)) {
                cohort.push(file);
                selected.add(file);
            }
        }
        const deadline = Date.now() + this.catchUp.passBudgetMs;
        for (const file of cohort) {
            try {
                const startOffset = this.getCursor(file).offset;
                shipped += await this.readFile(file, snapshotEnds?.get(file));
                for (let round = 0; round < this.catchUp.maxRounds && this.lastRead.backlog &&
                    this.lastRead.behind >= this.catchUp.minBehindBytes && Date.now() < deadline; round++) {
                    await new Promise<void>(resolve => setImmediate(resolve));
                    shipped += await this.readFile(file, snapshotEnds?.get(file));
                }
                this.reportCatchUp(file, startOffset);
            }
            catch (e) {
                this.activePartial.delete(file);
                this.usageObservations.delete(file);
                this.usageReader.forget(file);
                console.error(`earmark: error reading ${file}:`, e);
            }
        }
        await this.shipPolicyObservations();
        this.usageBacklog = files.some(file => this.pendingUsage(file, snapshotEnds?.get(file)));
        if (this.cfg.sources.opencode)
            shipped += await this.passOpencode();
        if (this.cfg.sources.openclaw === true)
            shipped += await this.passOpenclaw();
        await this.shipTmuxUpdates();
        return shipped;
    }
    private reportCatchUp(file: string, startOffset: number): void {
        const { behind, size } = this.lastRead;
        if (behind < this.catchUp.logBehindBytes) {
            this.catchUpLogged.delete(file);
            return;
        }
        const now = Date.now(), last = this.catchUpLogged.get(file);
        if (last !== undefined && now - last < this.catchUp.logEveryMs)
            return;
        this.catchUpLogged.set(file, now);
        const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
        const offset = size - behind;
        this.log(`earmark: catching up ${file}: ${mb(behind)} MB behind (cursor ${mb(offset)} of ${mb(size)} MB, +${mb(Math.max(0, offset - startOffset))} MB this pass)`);
    }
    private pendingUsage(file: string, endOffset?: number): boolean {
        if (this.prepared("SELECT 1 FROM ignored_files WHERE file=?").get(file))
            return false;
        try {
            const stat = fs.lstatSync(file, { bigint: true }), cur = this.getCursor(file);
            if (!stat.isFile() || stat.isSymbolicLink())
                return true;
            const size = Number(stat.size), target = Math.min(size, endOffset ?? size), identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
            const saved = this.prepared("SELECT descriptor FROM usage_source_pins WHERE file=?").get(file) as {
                descriptor: string;
            } | undefined;
            const pins = saved ? JSON.parse(saved.descriptor) as UsageSourcePin : null;
            if (pins && (pins.identity !== identity || size < pins.size || size === pins.size &&
                (String(stat.mtimeNs) !== pins.mtime || String(stat.ctimeNs) !== pins.ctime)))
                return true;
            const seen = this.usageObservations.get(file);
            const observedEof = seen && seen.scanned >= target && seen.identity === identity && seen.size === size &&
                seen.mtime === String(stat.mtimeNs) && seen.ctime === String(stat.ctimeNs);
            if (!pins)
                return !observedEof;
            if (cur.offset >= target)
                return false;
            return !observedEof;
        }
        catch {
            return true;
        }
    }
    private openclawMtimes = new Map<string, number>();
    private async refreshCollectionPolicy(): Promise<boolean> {
        if (this.cfg.role !== "agent")
            return true;
        try {
            const response = await fetch(`${this.cfg.hub.url}/api/v1/ledger/collection-policy`, { headers: { authorization: `Bearer ${this.cfg.hub.token}` }, signal: AbortSignal.timeout(5000) });
            if (!response.ok)
                throw new Error("Collection policy unavailable");
            const policy = await response.json() as {
                machine: string;
                ignored_folders: string[];
                policy_revision?: unknown;
                conversation_refresh?: unknown;
            };
            if (!Array.isArray(policy.ignored_folders) || !policy.ignored_folders.every((p) => typeof p === "string" && p.startsWith("/")))
                throw new Error("Invalid collection policy");
            this.db.transaction(() => {
                this.db.prepare("DELETE FROM ignored_folders WHERE machine=?").run(this.cfg.machineName);
                for (const p of policy.ignored_folders)
                    this.db.prepare("INSERT OR IGNORE INTO ignored_folders(machine,path) VALUES (?,?)").run(this.cfg.machineName, p);
                this.db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('collection_policy_cached','1')").run();
                const revision = validPolicyRevision(policy.policy_revision, policyDigest(this.db, this.cfg.machineName));
                if (revision)
                    this.db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('collection_policy_revision',?)").run(JSON.stringify(revision));
                else
                    this.db.prepare("DELETE FROM meta WHERE k='collection_policy_revision'").run();
                mirrorConversationRefresh(this.db, this.cfg.machineName, policy.conversation_refresh ?? []);
                this.db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES ('collection_policy_fetched_at',?)").run(new Date().toISOString());
            })();
            return true;
        }
        catch {
            return !!this.db.prepare("SELECT 1 FROM meta WHERE k='collection_policy_cached'").get();
        }
    }
    private canonical(cwd: string): CanonicalPathObservation {
        const cached = this.canonicalCache.get(cwd);
        if (cached)
            return cached;
        const observation = observeCanonicalPath(cwd, this.pathResolver);
        if (this.canonicalCache.size > 512)
            this.canonicalCache.clear();
        this.canonicalCache.set(cwd, observation);
        return observation;
    }
    private currentPolicy(): PolicyRevision | null {
        if (this.cfg.role !== "agent")
            return policyRevision(this.db, this.cfg.machineName);
        const fetched = this.db.prepare("SELECT v FROM meta WHERE k='collection_policy_fetched_at'").get() as {
            v: string;
        } | undefined;
        const at = fetched ? Date.parse(fetched.v) : NaN;
        if (!Number.isFinite(at) || Date.now() - at > POLICY_FRESHNESS_MS)
            return null;
        const stored = this.db.prepare("SELECT v FROM meta WHERE k='collection_policy_revision'").get() as {
            v: string;
        } | undefined;
        if (!stored)
            return null;
        try {
            return validPolicyRevision(JSON.parse(stored.v), policyDigest(this.db, this.cfg.machineName));
        }
        catch {
            return null;
        }
    }
    private pathEvidence(s: SessionMeta): SessionPathEvidence | null {
        if (!s.cwd)
            return null;
        const policy = this.currentPolicy();
        if (!policy)
            return null;
        if (!this.policyComplete)
            return null;
        const observation = this.canonical(s.cwd);
        if (observation.status === "unavailable")
            return null;
        return { schemaVersion: 1, originalPath: s.cwd, canonicalPath: observation.canonicalPath,
            status: observation.status, identity: observation.identity, capture: null,
            observedAt: new Date().toISOString(), policy };
    }
    private observePolicy(): void {
        const revision = this.currentPolicy();
        const roots = ignoredFolders(this.db, this.cfg.machineName).map(row => row.path)
            .filter(root => { const normalized = normalizeObservedPath(root); return normalized !== null && normalized !== "/"; }).sort();
        this.policyPage = { revision: null, sequence: 0, paths: [] };
        this.policyComplete = roots.length === 0;
        this.policyIncomplete = false;
        if (!revision || !roots.length)
            return;
        const rotation = policyRotationCursor(this.db, this.cfg.machineName) % roots.length;
        const activeBefore = new Set(activeExclusionFolders(this.db, this.cfg.machineName));
        const rotated = roots.length <= MAX_POLICY_PATHS ? roots
            : [...roots.slice(rotation), ...roots.slice(0, rotation)];
        const order = [...rotated.filter(root => activeBefore.has(root)), ...rotated.filter(root => !activeBefore.has(root))];
        const page = order.slice(0, MAX_POLICY_PATHS).map(root => {
            const observation = this.canonical(root);
            return { path: root, canonicalPath: observation.canonicalPath, status: observation.status };
        });
        const sequence = nextPolicyObservationSequence(this.db, this.cfg.machineName, revision);
        recordPolicyPathEvidence(this.db, this.cfg.machineName, { revision, sequence, paths: page });
        setPolicyRotationCursor(this.db, this.cfg.machineName, (rotation + page.length) % roots.length);
        this.policyPage = { revision, sequence, paths: page };
        const active = activeExclusionFolders(this.db, this.cfg.machineName);
        this.policyComplete = active.length <= MAX_POLICY_PATHS && active.every(root => page.some(entry => entry.path === root && entry.status !== "unavailable"));
        this.policyIncomplete = !this.policyComplete;
        const previousKnowledge = this.policyKnowledge;
        this.policyKnowledge = JSON.stringify({ active, paths: (this.db.prepare(`SELECT folder_path,canonical_path,status
      FROM policy_path_evidence WHERE machine=? ORDER BY folder_path,canonical_path`)
                .all(this.cfg.machineName) as {
                folder_path: string;
                canonical_path: string;
                status: string;
            }[])
                .map(row => [row.folder_path, row.canonical_path, row.status]) });
        if (this.policyKnowledge !== previousKnowledge)
            purgeExcludedDerivedHistory(this.db, this.cfg.machineName, this.cfg.machineName);
    }
    private policyPage: PolicyPathPage = { revision: null, sequence: 0, paths: [] };
    private policyComplete = true;
    private policyIncomplete = false;
    private policyKnowledge = "";
    private async shipPolicyObservations(): Promise<void> {
        if (!this.policyPage.paths.length || this.policyKnowledge === this.shippedPolicyPaths)
            return;
        await this.sink({ machineName: this.cfg.machineName, events: [], sessions: [], policyPaths: this.policyPage });
        this.shippedPolicyPaths = this.policyKnowledge;
    }
    private exclusionRoots(): string[] {
        return exclusionPaths(this.db, this.cfg.machineName, true);
    }
    private excluded(s: SessionMeta): boolean {
        return this.excludedAt(s, s.cwd) || !!s.ownCwd && this.excludedAt(s, s.ownCwd);
    }
    private excludedAt(s: SessionMeta, cwd: string | null): boolean {
        if (this.db.prepare("SELECT 1 FROM ignored_sessions WHERE machine=? AND session_key=?").get(this.cfg.machineName, s.sessionKey))
            return true;
        const roots = this.exclusionRoots();
        const real = cwd ? this.canonical(cwd).canonicalPath : null;
        const local = incognitoPath(cwd) || withinFolder(cwd, INCOGNITO_ROOT) || incognitoPath(real) || withinFolder(real, INCOGNITO_ROOT);
        if (!local && !roots.some((root) => withinFolder(cwd, root) || withinFolder(real, root)))
            return false;
        this.db.prepare("INSERT OR IGNORE INTO ignored_sessions(machine,session_key,session_uuid) VALUES (?,?,?)").run(this.cfg.machineName, s.sessionKey, s.sessionUuid);
        this.sessionCache.delete(s.sessionKey);
        return true;
    }
    private excludedPath(cwd: string): boolean {
        const real = this.canonical(cwd).canonicalPath;
        if (incognitoPath(cwd) || withinFolder(cwd, INCOGNITO_ROOT) || incognitoPath(real) || withinFolder(real, INCOGNITO_ROOT))
            return true;
        return this.exclusionRoots().some((root) => withinFolder(cwd, root) || withinFolder(real, root));
    }
    private async ship(batch: IngestBatch): Promise<number> {
        const hasRules = ignoredFolders(this.db, this.cfg.machineName).length > 0 || fs.existsSync(INCOGNITO_ROOT);
        const allowed = new Set(batch.sessions.filter((s) => !this.excluded(s) && (!hasRules || s.cwd || s.ownCwd)).map((s) => s.sessionKey));
        const sessions = batch.sessions.filter((s) => allowed.has(s.sessionKey))
            .map(({ ownCwd: _own, ...s }) => ({ ...s, pathEvidence: this.pathEvidence(s),
            ...(this.policyIncomplete ? { title: null, firstPrompt: null, promptSamples: [], prompts: [], tail: [] } : {}) }));
        const events = batch.events.filter((e) => allowed.has(e.sessionKey));
        const policyPaths = this.policyPage.paths.length ? this.policyPage : null;
        const policyChanged = policyPaths !== null && this.policyKnowledge !== this.shippedPolicyPaths;
        if (sessions.length || events.length || batch.harnessState?.length || policyChanged) {
            await this.sink({ ...batch, sessions, events, ...(policyPaths ? { policyPaths } : {}) });
            if (policyPaths)
                this.shippedPolicyPaths = this.policyKnowledge;
        }
        return events.length;
    }
    private async passOpenclaw(): Promise<number> {
        const dbs = discoverOpenclawDbs();
        if (dbs.length === 0)
            return 0;
        let changed = false;
        for (const p of dbs) {
            try {
                const mt = fs.statSync(p).mtimeMs;
                if (this.openclawMtimes.get(p) !== mt) {
                    changed = true;
                    this.openclawMtimes.set(p, mt);
                }
            }
            catch {
            }
        }
        if (!changed)
            return 0;
        const { events, sessions } = collectOpenclaw();
        for (const s of sessions) {
            if (this.excluded(s))
                continue;
            if (s.cwd && s.gitRemote === null)
                s.gitRemote = this.resolveGitRemote(s.cwd);
            if (s.cwd && s.marker === undefined)
                s.marker = this.resolveMarker(s.cwd);
        }
        if (events.length || sessions.length) {
            return this.ship({ machineName: this.cfg.machineName, machineInfo: this.machineInfo, agentVersion: VERSION, events, sessions });
        }
        return events.length;
    }
    private async passOpencode(): Promise<number> {
        let mtime = 0;
        try {
            mtime = fs.statSync(OPENCODE_DB_PATH).mtimeMs;
        }
        catch {
            return 0;
        }
        if (mtime === this.opencodeDbMtime)
            return 0;
        const raw = collectOpencode();
        const events = raw.events;
        const sessions = raw.sessions.map((s) => this.mergeSession(s));
        for (const s of sessions) {
            if (this.excluded(s))
                continue;
            if (s.cwd && s.gitRemote === null)
                s.gitRemote = this.resolveGitRemote(s.cwd);
            if (s.cwd && s.marker === undefined)
                s.marker = this.resolveMarker(s.cwd);
        }
        if (events.length || sessions.length) {
            await this.ship({ machineName: this.cfg.machineName, machineInfo: this.machineInfo, agentVersion: VERSION, events, sessions });
        }
        this.opencodeDbMtime = mtime;
        return events.length;
    }
    async runLoop(intervalMs = 15000, signal?: AbortSignal): Promise<void> {
        for (;;) {
            if (signal?.aborted)
                return;
            const n = await this.pass();
            if (n > 0)
                console.log(`earmark: collected ${n} events`);
            await sleep(intervalMs, signal);
            if (signal?.aborted)
                return;
        }
    }
    private async readFile(file: string, endOffset?: number): Promise<number> {
        this.lastRead = { backlog: false, behind: 0, size: 0 };
        if (this.prepared("SELECT 1 FROM ignored_files WHERE file=?").get(file))
            return 0;
        const cur = this.getCursor(file);
        let offset = cur.offset;
        const initial = usageSourcePin(file, offset);
        const saved = this.prepared("SELECT descriptor FROM usage_source_pins WHERE file=?").get(file) as {
            descriptor: string;
        } | undefined;
        let savedPin: UsageSourcePin | undefined;
        let resetReason = cur.inode !== null && cur.inode !== initial.inode ? `inode changed (${cur.inode} -> ${initial.inode})`
            : initial.size < offset ? `file shrank below the cursor (${initial.size} bytes)` : null;
        let touched = false;
        if (saved) {
            try {
                savedPin = JSON.parse(saved.descriptor);
                resetReason ??= usagePinMismatch(savedPin!, initial);
                touched = !resetReason && savedPin!.size === initial.size && (savedPin!.mtime !== initial.mtime || savedPin!.ctime !== initial.ctime);
            }
            catch {
                resetReason ??= "saved source pin unreadable";
            }
        }
        let reset = resetReason !== null;
        if (touched) {
            this.saveSourcePin(file, { ...initial, generation: savedPin!.generation });
            this.log(`earmark: ${file} timestamps changed at the same size (${initial.size} bytes) with its content pins intact: kept the cursor at ${offset}`);
        }
        const clearSource = () => {
            this.usageObservations.delete(file);
            this.activePartial.delete(file);
            for (const key of this.fileSessions.get(file) ?? [])
                this.sessionCache.delete(key);
            this.fileSessions.delete(file);
            if (cur.stateJson) {
                try {
                    const key = (JSON.parse(cur.stateJson) as CodexFileState).session?.sessionKey;
                    if (key)
                        this.sessionCache.delete(key);
                }
                catch { }
            }
            offset = 0;
            cur.stateJson = null;
        };
        if (reset) {
            this.usageReader.forget(file);
            clearSource();
        }
        if (!reset && saved && offset >= Math.min(initial.size, endOffset ?? initial.size)) {
            this.activePartial.delete(file);
            return 0;
        }
        const read = this.usageReader.read(file, offset, { endOffset });
        if (read.reset) {
            resetReason ??= "the reader saw the source replaced, shrunk or rewritten during the read";
            reset = true;
            clearSource();
        }
        const pins = usageSourcePin(file, read.offset);
        pins.generation = reset ? `${pins.identity}:${pins.mtime}:${pins.ctime}` : savedPin?.generation ?? read.generation;
        const sourceIdentity = pins.identity;
        if (!(read.generation === sourceIdentity || read.generation.startsWith(sourceIdentity + ":")) ||
            pins.size === initial.size && (pins.mtime !== initial.mtime || pins.ctime !== initial.ctime)) {
            this.usageReader.forget(file);
            throw new Error("Usage source changed before its cursor could be committed");
        }
        if (!read.records.length) {
            if (reset || !saved && read.offset === cur.offset && !read.partial)
                this.db.transaction(() => {
                    this.saveCursor(file, pins.inode, read.offset, cur.stateJson, resetReason);
                    this.saveSourcePin(file, pins);
                })();
            this.acceptedUsage(file, read, pins);
            return 0;
        }
        
        const isCodex = withinFolder(file, this.roots.codex), agyUuid = this.antigravityFile(file);
        let state: CodexFileState | null = null;
        if (isCodex)
            state = cur.stateJson ? JSON.parse(cur.stateJson) as CodexFileState : initialCodexState();
        const lines = read.records.flatMap(record => record.coverage === "complete" && record.json !== null ? [record.json] : []);
        let events: UsageEvent[];
        let sessions: SessionMeta[];
        if (agyUuid) {
            const res = parseAntigravityLines(lines, { sessionUuid: agyUuid });
            events = res.events;
            sessions = [];
            const workspace = this.antigravityWorkspaces().get(agyUuid);
            if (res.session && workspace) {
                const title = antigravityTitle(this.roots.antigravity, agyUuid);
                sessions = [{ ...res.session, cwd: workspace.cwd, ...(workspace.other ? { ownCwd: workspace.other } : {}),
                        title: title ? redactConversationText(title).text : null }];
            }
            else if (res.session) {
                this.usageReader.forget(file);
                this.usageObservations.delete(file);
                this.activePartial.delete(file);
                return 0;
            }
        }
        else if (isCodex) {
            const res = parseCodexLines(lines, state!);
            const name = res.session ? codexThreadName(path.join(path.dirname(this.roots.codex), "session_index.jsonl"), res.session.sessionUuid) : null;
            
            if (res.session && name)
                res.session.title = name;
            events = res.events;
            sessions = res.session ? [res.session] : [];
            const rl = res.state.rateLimits;
            if (rl && (!this.codexRateLimits || rl[0] > this.codexRateLimits[0]))
                this.codexRateLimits = rl;
            cur.stateJson = JSON.stringify(res.state);
        }
        else {
            const res = parseClaudeCodeLines(lines);
            events = res.events;
            sessions = [...res.sessions.values()];
        }
        this.fileSessions.set(file, new Set([...(this.fileSessions.get(file) ?? []), ...sessions.map(s => s.sessionKey)]));
        sessions = sessions.map((s) => this.mergeSession(s));
        for (const s of sessions) {
            if (this.excluded(s))
                continue;
            if (s.cwd && s.gitRemote === null)
                s.gitRemote = this.resolveGitRemote(s.cwd);
            if (s.cwd && s.marker === undefined)
                s.marker = this.resolveMarker(s.cwd);
        }
        let shipped = 0;
        if (events.length > 0 || sessions.length > 0) {
            const previousRateShipped = this.codexRateLimitsShippedTs;
            try {
                shipped = await this.ship({
                    machineName: this.cfg.machineName,
                    machineInfo: this.machineInfo,
                    harnessState: this.pendingHarnessState(),
                    agentVersion: VERSION,
                    events,
                    sessions,
                });
            }
            catch (error) {
                this.codexRateLimitsShippedTs = previousRateShipped;
                this.usageReader.forget(file);
                this.usageObservations.delete(file);
                this.activePartial.delete(file);
                throw error;
            }
        }
        if (sessions.length && sessions.every((s) => this.excluded(s))) {
            cur.stateJson = null;
            this.db.prepare("INSERT OR IGNORE INTO ignored_files(file) VALUES (?)").run(file);
        }
        this.db.transaction(() => {
            this.saveCursor(file, pins.inode, read.offset, cur.stateJson, resetReason);
            this.saveSourcePin(file, pins);
            const gap = this.db.prepare("INSERT OR IGNORE INTO usage_source_gaps(file,generation,start,end,coverage,sha256) VALUES(?,?,?,?,?,?)");
            for (const record of read.records)
                if (record.coverage !== "complete")
                    gap.run(file, pins.generation, record.start, record.end, record.coverage, record.sha256);
        })();
        this.acceptedUsage(file, read, pins);
        return shipped;
    }
    private acceptedUsage(file: string, read: ConversationReadResult, pins: UsageSourcePin): void {
        this.usageProgress += read.scannedBytes;
        this.lastRead = { backlog: read.backlog, behind: Math.max(0, pins.size - read.offset), size: pins.size };
        this.usageObservations.set(file, { scanned: read.scannedOffset, identity: pins.identity, size: pins.size, mtime: pins.mtime, ctime: pins.ctime });
        if (read.partial && read.backlog)
            this.activePartial.add(file);
        else
            this.activePartial.delete(file);
    }
    private saveSourcePin(file: string, pin: UsageSourcePin): void {
        this.db.prepare("INSERT INTO usage_source_pins(file,descriptor) VALUES(?,?) ON CONFLICT(file) DO UPDATE SET descriptor=excluded.descriptor")
            .run(file, JSON.stringify(pin));
    }
    private pendingHarnessState(): HarnessState[] | undefined {
        const rl = this.codexRateLimits;
        if (!rl || rl[0] === this.codexRateLimitsShippedTs)
            return undefined;
        this.codexRateLimitsShippedTs = rl[0];
        const raw = rl[1] ?? {};
        const p = raw.primary ?? {};
        return [
            {
                ts: rl[0],
                harness: "codex",
                planType: raw.plan_type ?? null,
                usedPercent: typeof p.used_percent === "number" ? p.used_percent : null,
                windowMinutes: typeof p.window_minutes === "number" ? p.window_minutes : null,
                resetsAt: typeof p.resets_at === "number" ? new Date(p.resets_at * 1000).toISOString() : null,
            },
        ];
    }
    private mergeSession(s: SessionMeta): SessionMeta {
        const prev = this.sessionCache.get(s.sessionKey);
        const merged: SessionMeta = prev
            ? {
                ...prev,
                cwd: s.cwd ?? prev.cwd,
                gitRemote: s.gitRemote ?? prev.gitRemote,
                gitBranch: s.gitBranch ?? prev.gitBranch,
                title: s.title ?? prev.title,
                firstPrompt: prev.firstPrompt ?? s.firstPrompt,
                promptSamples: prev.promptSamples.length >= s.promptSamples.length ? prev.promptSamples : s.promptSamples,
                prompts: [...prev.prompts, ...s.prompts].slice(-40),
                tail: [...(prev.tail ?? []), ...(s.tail ?? [])].slice(-TAIL_MAX),
                startedAt: minTs(prev.startedAt, s.startedAt),
                lastAt: maxTs(prev.lastAt, s.lastAt),
                modelMain: prev.modelMain ?? s.modelMain,
            }
            : s;
        const { subagentUuid: _sub, ...cached } = merged;
        this.sessionCache.set(s.sessionKey, cached);
        return { ...cached, ...(s.ownCwd ? { ownCwd: s.ownCwd } : {}), ...(s.subagentUuid ? { subagentUuid: s.subagentUuid } : {}) };
    }
    private markerCache = new Map<string, {
        dir: string;
        project: string;
        description?: string;
    } | null>();
    private async shipTmuxUpdates(): Promise<void> {
        const now = Date.now();
        const active = [...this.sessionCache.values()].filter((s) => !this.excluded(s) && s.cwd && s.lastAt && now - Date.parse(s.lastAt) < 10 * 60000);
        if (!active.length)
            return;
        let map: Map<string, string>;
        try {
            map = this.mapPanes(active.map((s) => ({ uuid: s.sessionUuid, harness: s.harness, cwd: s.cwd!, startedAt: s.startedAt })), (cwd) => !this.excludedPath(cwd));
        }
        catch {
            return;
        }
        const changed = active.filter((s) => {
            const t = map.get(s.sessionUuid) ?? null;
            if (t === null || (s.tmux ?? null) === t)
                return false;
            s.tmux = t;
            return true;
        });
        if (changed.length) {
            await this.ship({ machineName: this.cfg.machineName, agentVersion: VERSION, events: [], sessions: changed });
        }
    }
    private resolveMarker(cwd: string): {
        dir: string;
        project: string;
        description?: string;
    } | null {
        const cached = this.markerCache.get(cwd);
        if (cached !== undefined)
            return cached;
        let result: {
            dir: string;
            project: string;
            description?: string;
        } | null = null;
        let dir = cwd;
        for (let i = 0; i < 10; i++) {
            const file = path.join(dir, ".earmark");
            try {
                if (fs.existsSync(file)) {
                    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
                    if (typeof raw?.project === "string" && raw.project.trim()) {
                        result = {
                            dir,
                            project: raw.project.trim().slice(0, 80),
                            description: typeof raw.description === "string" ? raw.description.slice(0, 300) : undefined,
                        };
                    }
                    break;
                }
            }
            catch {
                break;
            }
            const parent = path.dirname(dir);
            if (parent === dir || dir === os.homedir() || dir === "/")
                break;
            dir = parent;
        }
        this.markerCache.set(cwd, result);
        return result;
    }
    private resolveGitRemote(cwd: string): string | null {
        const cached = this.gitRemoteCache.get(cwd);
        if (cached !== undefined)
            return cached;
        let remote: string | null = null;
        try {
            if (fs.existsSync(cwd)) {
                const out = execFileSync("git", ["-C", cwd, "config", "--get", "remote.origin.url"], {
                    encoding: "utf8",
                    timeout: 3000,
                    stdio: ["ignore", "pipe", "ignore"],
                }).trim();
                if (out)
                    remote = normalizeRemote(out);
            }
        }
        catch {
        }
        if (!remote) {
            const m = cwd.match(/github\.com\/([^/]+)\/([^/]+)/);
            if (m) {
                const repo = m[2].replace(/(--claude-worktrees.*|[-.]worktrees?([-.].*)?)$/, "");
                remote = `github.com/${m[1]}/${repo}`;
            }
        }
        this.gitRemoteCache.set(cwd, remote);
        return remote;
    }
    private getCursor(file: string): FileCursor {
        const row = this.prepared("SELECT inode, offset, state_json FROM cursors WHERE file = ?").get(file) as {
            inode: number | null;
            offset: number;
            state_json: string | null;
        } | undefined;
        return row
            ? { inode: row.inode, offset: row.offset, stateJson: row.state_json }
            : { inode: null, offset: 0, stateJson: null };
    }
    private saveCursor(file: string, inode: number, offset: number, stateJson: string | null, reason: string | null = null) {
        const previous = (this.prepared("SELECT offset FROM cursors WHERE file = ?").get(file) as {
            offset: number;
        } | undefined)?.offset ?? 0;
        if (offset < previous || reason !== null && previous > 0)
            this.log(`earmark: usage cursor for ${file} moved from ${previous} to ${offset}: ${reason ?? "no reason recorded (a bug: report it)"}`);
        this.db
            .prepare(`INSERT INTO cursors (file, inode, offset, state_json, updated_at)
         VALUES (?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
         ON CONFLICT(file) DO UPDATE SET inode=excluded.inode, offset=excluded.offset,
           state_json=excluded.state_json, updated_at=excluded.updated_at`)
            .run(file, inode, offset, stateJson);
    }
}
function usageSourcePin(file: string, offset: number): UsageSourcePin {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile() || st.size > BigInt(Number.MAX_SAFE_INTEGER))
            throw new Error("Unsupported usage source");
        const size = Number(st.size), at = Math.min(offset, size), prefixLength = Math.min(512, at), tailLength = Math.min(512, at), tailOffset = at - tailLength;
        const hash = (start: number, length: number) => {
            const bytes = Buffer.alloc(length);
            if (fs.readSync(fd, bytes, 0, length, start) !== length)
                throw new Error("Usage source pin unavailable");
            return createHash("sha256").update(bytes).digest("hex");
        };
        const prefixSha256 = hash(0, prefixLength), tailSha256 = hash(tailOffset, tailLength);
        const after = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(file, { bigint: true });
        if (!named.isFile() || named.isSymbolicLink() || named.dev !== st.dev || named.ino !== st.ino ||
            after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs)
            throw new Error("Usage source changed during pin capture");
        return { identity: `${st.dev}:${st.ino}:${st.birthtimeNs}`, inode: Number(st.ino), size, mtime: String(st.mtimeNs), ctime: String(st.ctimeNs),
            offset: at, prefixLength, prefixSha256, tailOffset, tailLength, tailSha256 };
    }
    finally {
        fs.closeSync(fd);
    }
}
function usagePinMismatch(saved: UsageSourcePin, current: UsageSourcePin): string | null {
    if (saved === null || typeof saved !== "object")
        return "saved source pin unreadable";
    if (saved.identity !== current.identity)
        return `source identity changed (${saved.identity} -> ${current.identity})`;
    if (saved.offset !== current.offset)
        return `saved pin offset ${saved.offset} is not the cursor ${current.offset}`;
    if (!Number.isSafeInteger(saved.size) || saved.size > current.size)
        return `file shrank (${saved.size} -> ${current.size} bytes)`;
    if (saved.prefixLength !== current.prefixLength || saved.prefixSha256 !== current.prefixSha256)
        return "the first bytes changed";
    if (saved.tailOffset !== current.tailOffset || saved.tailLength !== current.tailLength || saved.tailSha256 !== current.tailSha256)
        return "the bytes before the cursor changed";
    return null;
}
function glob(root: string, re: RegExp): string[] {
    const out: string[] = [];
    if (!fs.existsSync(root))
        return out;
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory())
                walk(p);
            else if (entry.isFile() && re.test(entry.name))
                out.push(p);
        }
    };
    walk(root);
    return out;
}
function gatherMachineInfo(): MachineInfo {
    const ips: string[] = [];
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const i of ifaces ?? []) {
            if (!i.internal && i.family === "IPv4")
                ips.push(i.address);
        }
    }
    return { platform: `${os.platform()} ${os.release()}`, arch: os.arch(), ips };
}
function minTs(a: string | null, b: string | null): string | null {
    if (!a)
        return b;
    if (!b)
        return a;
    return a < b ? a : b;
}
function maxTs(a: string | null, b: string | null): string | null {
    if (!a)
        return b;
    if (!b)
        return a;
    return a > b ? a : b;
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
        });
    });
}
