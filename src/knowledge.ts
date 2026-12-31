import { setImmediate as yieldLoop } from "node:timers/promises";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { findBin } from "./bin.js";
import { fuzzyIndex, pageLinks } from "./knowledge-links.js";
import { findSection, replaceSection, sections as pageSections, sectionText, SectionError } from "./knowledge-sections.js";
const BACKUP_GIT_MS = 10 * 60000;
const WIKI_UNAVAILABLE = "The knowledge library is not ready yet. Restore the prior wiki, or for a new wiki check Git and run earmark wiki init.";
const MAX_PAGE = 1000000;
export const INDEX_BUDGET_ENTRIES = 40000;
export const INDEX_BUDGET_BYTES = 100000000;
export class KnowledgeError extends Error {
    constructor(message: string, public status = 400, public details?: Record<string, unknown>) { super(message); }
}
function sectioned<T>(work: () => T): T {
    try {
        return work();
    }
    catch (e) {
        if (e instanceof SectionError)
            throw new KnowledgeError(e.message, e.status);
        throw e;
    }
}
export function pagePath(value: unknown): string {
    if (typeof value !== "string" || value.length > 400 || !value.endsWith(".md") ||
        /[\\\x00-\x1f\x7f:]/.test(value) || value.split("/").some((p) => !p || p.startsWith(".") || p.startsWith("-") || p.trim() !== p))
        throw new KnowledgeError("Use a Markdown path such as Projects/Earmark.md; hidden files and relative traversal are not allowed.");
    return value.normalize("NFC");
}
export type KnowledgeSummary = {
    path: string;
    title: string;
    section: string;
    version: string;
    excerpt: string;
    owner_handle: string | null;
    space: string;
    relative_path: string;
};
export type KnowledgeRevision = {
    revision: string;
    updated_at: string;
    author: string;
    summary: string;
};
export type KnowledgePage = KnowledgeSummary & KnowledgeRevision & {
    body: string;
};
export type KnowledgeChange = KnowledgeRevision & {
    author_handle: string | null;
    path: string;
    change: "added" | "modified" | "deleted";
    title: string;
    excerpt: string;
    owner_handle: string | null;
    space: string;
    relative_path: string;
};
const ACTIVITY_COMMITS = 5000;
type Entry = {
    path: string;
    oid: string;
    size: number;
};
const BATCH_BYTES = 8000000;
const batchHeader = (entry: Entry) => `${entry.oid} blob ${entry.size}\n`;
function* blobBatches(entries: Entry[]) {
    let batch: Entry[] = [], bytes = 0;
    for (const entry of entries) {
        const size = batchHeader(entry).length + entry.size + 1;
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || size > BATCH_BYTES)
            throw new Error("Invalid Git blob size");
        if (bytes + size > BATCH_BYTES) {
            yield batch;
            batch = [];
            bytes = 0;
        }
        batch.push(entry);
        bytes += size;
    }
    if (batch.length)
        yield batch;
}
export function knowledgeErrorCode(error: unknown): string {
    const e = error as {
        code?: unknown;
        killed?: boolean;
    };
    if (typeof e?.code === "number" && Number.isInteger(e.code))
        return String(e.code);
    if (typeof e?.code === "string" && /^E[A-Z0-9_]{1,63}$/.test(e.code))
        return e.code;
    if (e?.killed)
        return "TIMEOUT";
    return error instanceof KnowledgeError ? `HTTP_${error.status}` : "UNKNOWN";
}
type SpacePolicy = {
    version?: number;
    imported_owner?: string;
    shared_paths?: string[];
    labels?: Record<string, string>;
};
const HANDLE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const RELATED_STOPWORDS = new Set(("about above after again also siteowner anything before being below could does doing done during each from have having here into " +
    "just like make more most need needs only other over please same should some such than that their them then there these they this those " +
    "through under until very want wants were what when where which while will with would your yours earmark question okay fine going").split(" "));
export function knowledgeSpace(value: string): string {
    if (value === "all" || value === "shared" || (value.startsWith("agent:") && HANDLE.test(value.slice(6))))
        return value;
    throw new KnowledgeError("Choose shared, all, or agent:<handle> as the knowledge space.");
}
function pageDetails(name: string, oid: string, body: string) {
    const title = /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || path.posix.basename(name, ".md");
    const excerpt = body.replace(/<!--[\s\S]*?-->/g, "").replace(/^#+\s.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 220);
    return { path: name, version: oid, title, section: name.includes("/") ? name.split("/")[0] : "Overview", excerpt, body };
}
export class KnowledgeStore {
    private cache?: {
        head: string;
        data: Promise<Array<Omit<KnowledgeSummary, "owner_handle" | "space" | "relative_path"> & {
            body: string;
        }>>;
    };
    private policyCache?: {
        head: string;
        policy: SpacePolicy;
    };
    private linkCache?: {
        head: string;
        data: Promise<Map<string, string[]>>;
    };
    private activityCache?: {
        head: string;
        data: ReturnType<KnowledgeStore["changes"]>;
    };
    private warned = new Set<string>();
    private warnOnce(key: string, line: string) { if (this.warned.has(key))
        return; if (this.warned.size > 1000)
        this.warned.clear(); this.warned.add(key); this.log(line); }
    private blobCache = new Map<string, ReturnType<typeof pageDetails>>();
    private revisionCache?: {
        head: string;
        byPath: Map<string, KnowledgeRevision | string>;
        ready: Promise<void>;
    };
    private graph: {
        head: string | null;
        pending?: Promise<void>;
    } = { head: null };
    graphDelayMs = 30000;
    constructor(public readonly directory: string, private readonly log: (line: string) => void = line => console.error(line), private readonly maintainGraph = false) { }
    private warning(message: string) {
        try {
            this.log(`earmark knowledge: ${message}`);
        }
        catch { }
    }
    async git(args: string[], input?: string, env: NodeJS.ProcessEnv = {}, timeout = 20000): Promise<Buffer> {
        const binary = findBin("git");
        if (!binary)
            throw new KnowledgeError("Git is unavailable on the knowledge host.", 503);
        return new Promise((resolve, reject) => {
            const child = execFile(binary, ["--git-dir", this.directory, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", ...args], { encoding: "buffer", timeout, maxBuffer: 32000000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env } }, (error, stdout) => {
                if (error && (error as {
                    killed?: boolean;
                }).killed)
                    error.message = `${error.message.trimEnd()} (timed out after ${timeout / 1000} s)`;
                if (error) {
                    const command = args[0] === "-c" ? args[2] : args[0];
                    if (!(command === "merge-base" && error.code === 1)) {
                        const op = /^[a-z-]+$/.test(command) ? command : "command";
                        const batch = command === "cat-file" && args[1] === "--batch" ? " --batch" : "";
                        this.warning(`git ${op}${batch} failed code=${knowledgeErrorCode(error)}`);
                    }
                    return reject(error);
                }
                resolve(stdout);
            });
            child.stdin?.on("error", () => { });
            child.stdin?.end(input);
        });
    }
    async initializeForNewHub(dbPath: string, mode: "start" | "init" = "start"): Promise<void> {
        try {
            await this.prepareWiki(dbPath, mode === "init");
        }
        catch {
            if (mode === "init")
                throw new KnowledgeError("Cannot safely create a wiki. Check Git and folder permissions. If the library existed before, restore it. No history was replaced.", 503);
            this.warning(WIKI_UNAVAILABLE);
        }
    }
    private async prepareWiki(dbPath: string, explicit: boolean) {
        const root = path.dirname(this.directory), db = path.basename(dbPath);
        const pending = this.directory + ".initializing", seal = this.directory + ".initialized";
        const files = await fs.readdir(root);
        const stat = (name: string) => fs.lstat(name).catch(error => {
            if (error.code !== "ENOENT")
                throw error;
            return undefined;
        });
        const owned = (s: {
            uid: number;
        }) => !process.getuid || s.uid === process.getuid();
        const target = await stat(this.directory), finished = await stat(seal), claim = await stat(pending);
        if (!explicit && (claim || finished || files.some(name => name === db || name.startsWith(db + "-") || name === "backups")))
            return;
        const backupDir = path.join(root, "backups");
        const backups = await stat(backupDir);
        if (backups && (!backups.isDirectory() || !owned(backups)))
            throw new Error();
        const bundles = backups ? await fs.readdir(backupDir) : [];
        if ([...files, ...bundles].some(name => /(?:^|[.-])knowledge\.bundle$/i.test(name)))
            throw new Error();
        if (target && (!target.isDirectory() || !owned(target)))
            throw new Error();
        if (target && (await fs.readdir(this.directory)).length) {
            if (explicit)
                throw new Error();
            if ((await this.git(["rev-parse", "--is-bare-repository"])).toString().trim() !== "true" ||
                !(await this.git(["symbolic-ref", "HEAD"])).toString().startsWith("refs/heads/") ||
                (await this.git(["for-each-ref", "--count=1"])).length)
                return;
            const objects = (await this.git(["count-objects", "-v"])).toString();
            if (!/^count: 0$/m.test(objects) || !/^in-pack: 0$/m.test(objects))
                return;
            const id = await this.createRoot();
            await fs.writeFile(seal, id, { flag: "wx", mode: 0o600 });
            return;
        }
        const receipt = "preparing empty wiki v1\n";
        if (claim && (!claim.isFile() || !owned(claim) || claim.nlink !== 1 || claim.size !== receipt.length ||
            await fs.readFile(pending, "utf8") !== receipt))
            throw new Error();
        if (!finished) {
            if (!claim)
                await fs.writeFile(pending, receipt, { flag: "wx", mode: 0o600 });
            if (target && !explicit)
                throw new Error();
            const stage = await fs.mkdtemp(path.join(root, ".wiki-init-"));
            try {
                const repo = new KnowledgeStore(path.join(stage, "library.git"), () => { });
                await fs.mkdir(repo.directory, { mode: 0o700 });
                await repo.git(["init", "--bare", "--template=", "-b", "main"]);
                const id = await repo.createRoot();
                await fs.writeFile(path.join(stage, "root"), id, { mode: 0o600 });
                await fs.rename(stage, seal);
            }
            catch (error) {
                await fs.rm(stage, { recursive: true, force: true });
                throw error;
            }
            await fs.unlink(pending);
        }
        else if (!finished.isDirectory() || !owned(finished))
            throw new Error();
        const repo = new KnowledgeStore(path.join(seal, "library.git"), () => { });
        const staged = await fs.lstat(repo.directory), record = path.join(seal, "root"), info = await fs.lstat(record);
        if (!staged.isDirectory() || !owned(staged) || !info.isFile() || !owned(info) || info.size !== 40 ||
            await repo.head() !== await fs.readFile(record, "utf8") ||
            (await repo.git(["rev-list", "--count", "HEAD"])).toString().trim() !== "1" ||
            (await repo.git(["ls-tree", "HEAD"])).length)
            throw new Error();
        await fs.rename(repo.directory, this.directory);
    }
    private async createRoot() {
        const tree = (await this.git(["mktree"], "")).toString().trim();
        const commit = (await this.git(["commit-tree", tree], "Initialize knowledge library\n", {
            GIT_AUTHOR_NAME: "earmark", GIT_AUTHOR_EMAIL: "knowledge@earmark.local",
            GIT_COMMITTER_NAME: "earmark", GIT_COMMITTER_EMAIL: "knowledge@earmark.local",
        })).toString().trim();
        await this.git(["update-ref", "HEAD", commit, ""]);
        return this.head();
    }
    async head(): Promise<string> {
        try {
            return (await this.git(["rev-parse", "--verify", "HEAD"])).toString().trim();
        }
        catch {
            throw new KnowledgeError(WIKI_UNAVAILABLE, 503);
        }
    }
    private async policy(revision?: string): Promise<SpacePolicy> {
        const head = revision ?? await this.head();
        if (this.policyCache?.head === head)
            return this.policyCache.policy;
        const entry = (await this.git(["ls-tree", head, "--", ".earmark-spaces.json"])).toString();
        let policy: SpacePolicy = {};
        if (entry) {
            try {
                policy = JSON.parse((await this.git(["show", `${head}:.earmark-spaces.json`])).toString());
                if (!policy || Array.isArray(policy) || policy.version !== 1 || typeof policy.imported_owner !== "string" || !HANDLE.test(policy.imported_owner) ||
                    (policy.shared_paths !== undefined && (!Array.isArray(policy.shared_paths) || !policy.shared_paths.every((p) => typeof p === "string" && pagePath(p) === p))) ||
                    (policy.labels !== undefined && (typeof policy.labels !== "object" || !policy.labels || Array.isArray(policy.labels) || Object.entries(policy.labels).some(([key, val]) => !HANDLE.test(key) || typeof val !== "string" || !val.trim() || val.length > 80))))
                    throw new Error("Invalid policy");
            }
            catch {
                throw new KnowledgeError("Knowledge space ownership needs attention on the host.", 503);
            }
        }
        this.policyCache = { head, policy };
        return policy;
    }
    private ownership(name: string, policy: SpacePolicy) {
        const agentPath = /^agents\/([^/]+?)(?:\.md$|\/)/i.exec(name);
        let owner: string | null = null;
        let relative = name.replace(/^shared\//i, "");
        if (agentPath) {
            owner = agentPath[1].toLowerCase();
            if (!HANDLE.test(owner))
                throw new KnowledgeError("Agent pages need a registered-style handle in their path.");
            relative = name.slice(agentPath[0].length) || "Notebook.md";
        }
        else if (!/^shared\//i.test(name) && !policy.shared_paths?.includes(name))
            owner = policy.imported_owner || null;
        return { owner_handle: owner, space: owner ? `agent:${owner}` : "shared", relative_path: relative };
    }
    async owner(name: string): Promise<string | null> { return this.ownership(pagePath(name), await this.policy()).owner_handle; }
    async agentBacklog(handle: string): Promise<{
        owner_handle: string | null;
        body: string;
    } | null> {
        if (!HANDLE.test(handle))
            throw new KnowledgeError("Invalid backlog handle.");
        const name = pagePath(`Agents/${handle}/Backlog.md`);
        const head = await this.head();
        const tree = await this.git(["ls-tree", "-l", "-z", head, "--", name]);
        const line = tree.toString().split("\0").find(row => row.endsWith(`\t${name}`));
        if (!line)
            return null;
        const [mode, type, oid, size] = line.split("\t")[0].trim().split(/\s+/);
        if (!["100644", "100755"].includes(mode) || type !== "blob" || !(Number(size) <= MAX_PAGE))
            return null;
        const { owner_handle } = this.ownership(name, await this.policy(head));
        const body = (await this.git(["cat-file", "blob", oid])).toString("utf8");
        return { owner_handle, body };
    }
    async spaceLabels(): Promise<Record<string, string>> { return (await this.policy()).labels || {}; }
    private async entries(revision: string, keepOversize = false): Promise<Array<Entry & {
        oversize?: true;
    }>> {
        const raw = (await this.git(["ls-tree", "-r", "-l", "-z", revision])).toString();
        return raw.split("\0").filter(Boolean).flatMap((line) => {
            const tab = line.indexOf("\t"), [mode, type, oid, size] = line.slice(0, tab).trim().split(/\s+/);
            const name = line.slice(tab + 1);
            if (type !== "blob" || !["100644", "100755"].includes(mode))
                return [];
            try {
                if (pagePath(name) !== name)
                    return [];
            }
            catch {
                return [];
            }
            if (Number(size) > MAX_PAGE && keepOversize)
                return [{ path: name, oid, size: Number(size), oversize: true as const }];
            if (Number(size) > MAX_PAGE) {
                this.warnOnce(`oversize:${oid}`, `earmark knowledge: ${name} is ${size} bytes, over the ${MAX_PAGE}-byte page limit; left out of the index`);
                return [];
            }
            return [{ path: name, oid, size: Number(size) }];
        });
    }
    private async indexed(head: string) {
        if (this.cache?.head === head)
            return this.cache.data;
        const data = (async () => {
            const entries = await this.entries(head);
            const bytes = entries.reduce((n, e) => n + e.size, 0);
            if (entries.length > INDEX_BUDGET_ENTRIES || bytes > INDEX_BUDGET_BYTES)
                this.warnOnce(`budget:${head}`, `earmark knowledge: the library is ${entries.length} pages, ${bytes} bytes, over the index budget (${INDEX_BUDGET_ENTRIES} pages, ${INDEX_BUDGET_BYTES} bytes); indexing it anyway, trim or archive large pages`);
            const key = (e: Entry) => `${e.path}\0${e.oid}`, known = this.blobCache;
            const fresh = entries.filter((e) => !known.has(key(e)));
            const read = new Map<string, ReturnType<typeof pageDetails>>();
            for (const batch of blobBatches(fresh)) {
                const raw = await this.git(["cat-file", "--batch"], batch.map(e => e.oid).join("\n") + "\n");
                let offset = 0;
                for (const entry of batch) {
                    const header = batchHeader(entry), start = offset + header.length, end = start + entry.size;
                    if (raw.toString("utf8", offset, start) !== header || raw[end] !== 10)
                        throw Object.assign(new Error("Invalid Git blob response"), { code: "ERR_GIT_BATCH" });
                    read.set(key(entry), pageDetails(entry.path, entry.oid, raw.toString("utf8", start, end)));
                    offset = end + 1;
                }
                if (offset !== raw.length)
                    throw Object.assign(new Error("Unexpected Git batch bytes"), { code: "ERR_GIT_BATCH" });
            }
            const pages = entries.map((e) => read.get(key(e)) ?? known.get(key(e))!);
            if (this.cache?.head === head)
                this.blobCache = new Map(entries.map((e, i) => [key(e), pages[i]]));
            return pages;
        })();
        this.cache = { head, data };
        try {
            return await data;
        }
        catch (e) {
            if (this.cache?.head === head)
                this.cache = undefined;
            throw e;
        }
    }
    async checkStartupRead(): Promise<void> {
        try {
            const head = await this.head();
            const pages = await this.indexed(head);
            if (!pages.length) {
                this.warning("startup read skipped: no indexable pages");
                return;
            }
            await this.read(pages[0].path, head);
            this.warning(`startup read OK pages=${pages.length}`);
        }
        catch (error) {
            this.warning(`startup read failed code=${knowledgeErrorCode(error)}. ${WIKI_UNAVAILABLE}`);
        }
    }
    private async changes(head: string): Promise<{
        commits: Array<KnowledgeRevision & {
            author_handle: string | null;
            files: Array<{
                path: string;
                change: KnowledgeChange["change"];
            }>;
        }>;
        truncated: boolean;
    }> {
        if (this.activityCache?.head === head)
            return this.activityCache.data;
        const data = (async () => {
            const raw = (await this.git(["-c", "core.quotePath=false", "log", `--max-count=${ACTIVITY_COMMITS}`, "--no-renames", "--name-status",
                "--format=%x1e%H%x1f%aI%x1f%an%x1f%(trailers:key=Earmark-Agent,valueonly,separator=%x2c)%x1f%s%x1f", head])).toString();
            const commits = raw.split("\x1e").filter(Boolean).flatMap((record) => {
                const fields = record.split("\x1f");
                if (fields.length < 6 || !/^[0-9a-f]{40}$/.test(fields[0]))
                    return [];
                const [revision, updated_at, author, trailer] = fields, summary = fields.slice(4, -1).join(" "), rest = fields.at(-1)!;
                const handle = trailer.split(",")[0]?.trim().toLowerCase() || "";
                const files = rest.split("\n").flatMap((line) => {
                    const tab = line.indexOf("\t");
                    if (tab < 0)
                        return [];
                    const status = line[0], name = line.slice(tab + 1);
                    try {
                        if (pagePath(name) !== name)
                            return [];
                    }
                    catch {
                        return [];
                    }
                    return [{ path: name, change: status === "A" ? "added" as const : status === "D" ? "deleted" as const : "modified" as const }];
                });
                return [{ revision, updated_at, author, author_handle: HANDLE.test(handle) ? handle : null, summary, files }];
            });
            return { commits, truncated: commits.length >= ACTIVITY_COMMITS };
        })();
        this.activityCache = { head, data };
        try {
            return await data;
        }
        catch (e) {
            if (this.activityCache?.head === head)
                this.activityCache = undefined;
            throw e;
        }
    }
    async activity(options: {
        space?: string;
        offset?: number;
        limit?: number;
        latest?: boolean;
        archive?: boolean;
        path?: string;
    } = {}) {
        const space = knowledgeSpace(options.space || "all");
        const head = await this.head();
        const policy = await this.policy();
        const pages = new Map((await this.indexed(head)).map((p) => [p.path, p]));
        const { commits, truncated } = await this.changes(head);
        const only = options.path ? pagePath(options.path) : null;
        const seen = new Set<string>(), rows: KnowledgeChange[] = [];
        for (const commit of commits)
            for (const file of commit.files) {
                if (only && file.path !== only)
                    continue;
                const own = this.ownership(file.path, policy);
                if (space !== "all" && own.space !== space)
                    continue;
                if (!options.archive && own.relative_path.startsWith("Archive/"))
                    continue;
                if (options.latest) {
                    if (seen.has(file.path) || !pages.has(file.path))
                        continue;
                    seen.add(file.path);
                }
                const page = pages.get(file.path);
                const { files: _files, ...revision } = commit;
                rows.push({ ...revision, ...own, path: file.path, change: file.change,
                    title: page?.title || path.posix.basename(file.path, ".md"), excerpt: page?.excerpt.slice(0, 160) || "" });
            }
        const offset = Math.max(0, options.offset || 0), limit = Math.max(1, Math.min(200, options.limit || 50));
        return { revision: head, total: rows.length, truncated, entries: rows.slice(offset, offset + limit), more: offset + limit < rows.length };
    }
    async change(name: string, revision: string) {
        name = pagePath(name);
        if (!/^[0-9a-f]{40}$/.test(revision || ""))
            throw new KnowledgeError("Invalid revision.");
        await this.checkedRevision(revision);
        const diff = (await this.git(["-c", "core.quotePath=false", "show", "--no-color", "--no-renames", "--format=", "--unified=3", revision, "--", name])).toString();
        const limit = 200000;
        return { path: name, revision, diff: diff.slice(0, limit), truncated: diff.length > limit };
    }
    async questionIndex() {
        const head = await this.head(), policy = await this.policy(head);
        return {
            pages: await this.indexed(head),
            ownership: (name: string) => this.ownership(name, policy),
            credit: (name: string) => this.latestRevision(name, head),
        };
    }
    async list(query = "", prefix = "", archive = false, offset = 0, limit = 100, space = "all", sort: "path" | "recent" = "path") {
        knowledgeSpace(space);
        const head = await this.head();
        const policy = await this.policy();
        const latest = new Map<string, KnowledgeRevision & {
            author_handle: string | null;
            rank: number;
        }>();
        if (sort === "recent")
            (await this.changes(head)).commits.forEach(({ files, ...commit }, rank) => { for (const file of files)
                if (!latest.has(file.path))
                    latest.set(file.path, { ...commit, rank }); });
        const all = (await this.indexed(head)).map((p) => {
            const own = this.ownership(p.path, policy);
            return { ...p, ...own, section: own.relative_path.includes("/") ? own.relative_path.split("/")[0] : "Overview" };
        }).filter((p) => space === "all" || p.space === space);
        const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
        const pages = all.filter((p) => (!prefix || p.relative_path.startsWith(prefix) || p.path.startsWith(prefix)) && (archive || !p.relative_path.startsWith("Archive/")) &&
            words.every((word) => `${p.path}\n${p.body}`.toLocaleLowerCase().includes(word)))
            .sort((a, b) => Number(words.every((w) => b.title.toLocaleLowerCase().includes(w))) - Number(words.every((w) => a.title.toLocaleLowerCase().includes(w))) ||
            (sort === "recent" ? (latest.get(a.path)?.rank ?? Infinity) - (latest.get(b.path)?.rank ?? Infinity) || 0 : 0) || a.path.localeCompare(b.path));
        return { revision: head, total: pages.length, sections: [...new Set(all.map((p) => p.section))].sort(),
            pages: pages.slice(offset, offset + limit).map(({ body, ...p }) => {
                const at = words.length ? body.toLocaleLowerCase().indexOf(words[0]) : -1;
                const changed = latest.get(p.path);
                return { ...p, excerpt: at >= 0 ? body.slice(Math.max(0, at - 60), at + 180).replace(/\s+/g, " ") : p.excerpt,
                    ...(sort === "recent" ? { updated_at: changed?.updated_at ?? null, author: changed?.author ?? null, author_handle: changed?.author_handle ?? null } : {}) };
            }), more: offset + limit < pages.length };
    }
    async related(text: string, space = "shared", limit = 3): Promise<Array<{
        path: string;
        title: string;
        excerpt: string;
        matched: number;
    }>> {
        knowledgeSpace(space);
        const words = [...new Set(text.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]{3,}/gu) ?? [])]
            .map(w => w.replace(/'s$/, "")).filter(w => w.length >= 4 && !RELATED_STOPWORDS.has(w)).slice(0, 16);
        if (words.length < 2)
            return [];
        const need = Math.max(2, Math.ceil(words.length / 2));
        const head = await this.head(), policy = await this.policy(head);
        const pages = await this.indexed(head);
        const query = new Set(words);
        const tokens = (text: string) => (text.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? []).map(w => w.replace(/'s$/, ""));
        const results = [];
        let remaining = 8192;
        for (const p of pages) {
            const own = this.ownership(p.path, policy);
            if ((space !== "all" && own.space !== space) || own.relative_path.startsWith("Archive/"))
                continue;
            const title = new Set(tokens(p.title));
            let best: string[] = [], passage = "";
            for (const paragraph of p.body.split(/\n\s*\n/)) {
                const passages = new Map<number, Set<string>>();
                for (const match of paragraph.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu)) {
                    if (--remaining === 0) {
                        await yieldLoop();
                        remaining = 8192;
                    }
                    const window = Math.floor(match.index / 1000), end = match.index + match[0].length;
                    for (const folded of tokens(match[0])) {
                        if (!query.has(folded))
                            continue;
                        for (const n of [window, window - 1]) {
                            if (n < 0 || end > n * 1000 + 1200)
                                continue;
                            const hits = passages.get(n) ?? new Set<string>();
                            hits.add(folded);
                            passages.set(n, hits);
                        }
                    }
                }
                for (const [n, hits] of passages) {
                    if (hits.size > best.length) {
                        best = [...hits];
                        passage = paragraph.slice(n * 1000, n * 1000 + 1200);
                    }
                }
            }
            if (best.length >= need)
                results.push({ path: p.path, title: p.title, excerpt: passage.slice(0, 240).replace(/\s+/g, " "), matched: best.length, inTitle: best.filter(w => title.has(w)).length });
        }
        return results
            .sort((a, b) => b.matched - a.matched || b.inTitle - a.inTitle || a.path.localeCompare(b.path))
            .slice(0, limit).map(({ inTitle, ...r }) => r);
    }
    private async checkedRevision(revision?: string) {
        const head = await this.head();
        if (!revision)
            return head;
        if (!/^[0-9a-f]{40}$/.test(revision))
            throw new KnowledgeError("Invalid revision.");
        try {
            await this.git(["merge-base", "--is-ancestor", revision, head]);
        }
        catch {
            throw new KnowledgeError("Revision is not in this library's history.", 404);
        }
        return revision;
    }
    async history(name: string, offset = 0, limit = 30, revision?: string): Promise<{
        revisions: KnowledgeRevision[];
        more: boolean;
    }> {
        name = pagePath(name);
        const head = await this.checkedRevision(revision);
        const raw = (await this.git(["log", "-z", `--skip=${offset}`, `--max-count=${limit + 1}`, "--format=%H%x00%aI%x00%an%x00%s", head, "--", name])).toString().split("\0");
        const revisions: KnowledgeRevision[] = [];
        for (let i = 0; i + 3 < raw.length; i += 4)
            revisions.push({ revision: raw[i].trim(), updated_at: raw[i + 1], author: raw[i + 2], summary: raw[i + 3] });
        return { revisions: revisions.slice(0, limit), more: revisions.length > limit };
    }
    async read(name: string, revision?: string): Promise<KnowledgePage> {
        name = pagePath(name);
        const current = await this.head();
        const head = revision === undefined || revision === current ? current : await this.checkedRevision(revision);
        const page = (await this.indexed(head)).find((p) => p.path === name);
        if (!page)
            throw new KnowledgeError("Page not found.", 404);
        const latest = head === current ? await this.latestRevision(name, head) : (await this.history(name, 0, 1, head)).revisions[0];
        return { ...page, ...latest, ...this.ownership(name, await this.policy()), revision: head };
    }
    private async latestRevision(name: string, head: string): Promise<KnowledgeRevision> {
        let cache = this.revisionCache;
        if (cache?.head !== head) {
            const previous = cache;
            const byPath = new Map<string, KnowledgeRevision | string>();
            const ready = (async () => {
                if (!previous)
                    return;
                await previous.ready;
                try {
                    await this.git(["merge-base", "--is-ancestor", previous.head, head]);
                }
                catch {
                    return;
                }
                const raw = (await this.git(["log", "--no-renames", "--name-status", "-z", "--max-count=501", "--format=%x1e%H %P", `${previous.head}..${head}`])).toString();
                const records = raw.split("\x1e").filter(Boolean);
                if (records.length > 500)
                    return;
                const touched = new Map<string, string>();
                for (const record of records) {
                    const [header, ...rest] = record.split("\0");
                    const [commit, ...parents] = header.trim().split(" ").filter(Boolean);
                    if (!/^[0-9a-f]{40}$/.test(commit) || parents.length !== 1)
                        return;
                    for (let i = 0; i + 1 < rest.length; i += 2)
                        if (!touched.has(rest[i + 1]))
                            touched.set(rest[i + 1], commit);
                }
                for (const [path, value] of previous.byPath)
                    byPath.set(path, value);
                for (const [path, commit] of touched)
                    byPath.set(path, commit);
            })().catch(() => { byPath.clear(); });
            cache = this.revisionCache = { head, byPath, ready };
        }
        await cache.ready;
        if (this.maintainGraph)
            void this.refreshGraph(head);
        const known = cache.byPath.get(name);
        if (known !== undefined && typeof known !== "string")
            return known;
        const latest = (await this.history(name, 0, 1, known ?? head)).revisions[0];
        if (latest && this.revisionCache === cache)
            cache.byPath.set(name, latest);
        return latest;
    }
    async backlinks(name: string, archive = false) {
        name = pagePath(name);
        const head = await this.head();
        if (this.linkCache?.head !== head) {
            const data = this.indexed(head).then((pages) => {
                const sorted = pages.map((p) => p.path).sort((a, b) => a.localeCompare(b));
                const paths = new Set(sorted), fuzzy = fuzzyIndex(sorted);
                const into = new Map<string, string[]>();
                for (const page of pages)
                    for (const target of pageLinks(page.path, page.body, paths, fuzzy))
                        into.set(target, [...(into.get(target) ?? []), page.path]);
                return into;
            });
            this.linkCache = { head, data };
            data.catch(() => { if (this.linkCache?.data === data)
                this.linkCache = undefined; });
        }
        const sources = (await this.linkCache!.data).get(name) ?? [];
        const policy = await this.policy();
        const byPath = new Map((await this.indexed(head)).map((p) => [p.path, p]));
        const pages = sources.map((source) => ({ path: source, title: byPath.get(source)?.title ?? source, ...this.ownership(source, policy) }))
            .filter((p) => archive || !p.relative_path.startsWith("Archive/"))
            .sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
        return { path: name, revision: head, pages };
    }
    refreshGraph(head: string): Promise<void> | undefined {
        if (this.graph.head === head || this.graph.pending)
            return this.graph.pending;
        const first = this.graph.head === null;
        const run = (async () => {
            if (!first)
                await new Promise((resolve) => setTimeout(resolve, this.graphDelayMs).unref?.());
            const covered = await this.head();
            const started = Date.now();
            await this.git(["commit-graph", "write", "--reachable", "--changed-paths", "--split"], undefined, {}, 120000);
            this.graph.head = covered;
            if (first)
                this.warning(`commit-graph written in ${Date.now() - started} ms`);
        })().catch(() => { this.graph.head = head; this.warning("commit-graph refresh failed; reads stay correct, only slower. Retried after the next save."); })
            .finally(() => { if (this.graph.pending === run)
            this.graph.pending = undefined; });
        this.graph.pending = run;
        return run;
    }
    private async isPageVersion(name: string, head: string, oid: string): Promise<boolean> {
        if (!/^[0-9a-f]{40}$/.test(oid))
            return false;
        try {
            return !!(await this.git(["log", "-1", "--format=%H", `--find-object=${oid}`, head, "--", name])).toString().trim();
        }
        catch {
            return false;
        }
    }
    async sections(name: string, revision?: string) {
        const page = await this.read(name, revision);
        return { path: page.path, version: page.version, revision: page.revision, owner_handle: page.owner_handle, space: page.space,
            sections: pageSections(page.body).map(({ index, level, heading }) => ({ index, level, heading })) };
    }
    async section(name: string, ref: string, revision?: string) {
        const page = await this.read(name, revision);
        const s = sectioned(() => findSection(pageSections(page.body), ref));
        return { path: page.path, version: page.version, revision: page.revision, owner_handle: page.owner_handle, space: page.space,
            index: s.index, level: s.level, heading: s.heading, body: sectionText(page.body, s) };
    }
    async saveSection(name: string, ref: string, body: string, base: string, author: {
        name: string;
        handle: string;
        machine: string | null;
    }, summary: string) {
        name = pagePath(name);
        if (typeof base !== "string" || !/^[0-9a-f]{40}$/.test(base))
            throw new KnowledgeError("Supply base_version: the page version you read the section from.");
        if (typeof body !== "string" || Buffer.byteLength(body) > MAX_PAGE || body.includes("\0"))
            throw new KnowledgeError("Section must be Markdown text under 1 MB.");
        const head = await this.head();
        if (!(await this.isPageVersion(name, head, base)))
            throw new KnowledgeError("That base_version is not a version of this page. Read the section again.", 409);
        const text = (await this.git(["cat-file", "blob", base])).toString("utf8");
        const s = sectioned(() => findSection(pageSections(text), ref));
        const next = sectioned(() => replaceSection(text, s, body));
        const renamed = pageSections(next).find((n) => n.start === s.start);
        this.warning(`section replace @${s.index} level ${s.level}`);
        const page = await this.save(name, next, base, author, summary.trim() ? summary : `Update section ${renamed?.heading || s.heading}`.slice(0, 180));
        return { ...page, section: { index: s.index, level: s.level, heading: renamed?.heading ?? s.heading } };
    }
    private async mergeStale(name: string, head: string, base: string, current: string, body: string, temporary: string): Promise<string> {
        const stale = "This page changed since you opened it. Your draft is safe; read the latest page and merge your changes before saving.";
        if (!(await this.isPageVersion(name, head, base))) {
            this.warning("stale save refused: its base is not a version of this page");
            throw new KnowledgeError(stale, 409);
        }
        const [older, latest] = await Promise.all([base, current].map((oid) => this.git(["cat-file", "blob", oid])));
        const files = { saved: path.join(temporary, "saved.md"), base: path.join(temporary, "base.md"), yours: path.join(temporary, "yours.md") };
        await Promise.all([fs.writeFile(files.saved, latest, { mode: 0o600 }), fs.writeFile(files.base, older, { mode: 0o600 }), fs.writeFile(files.yours, body, { mode: 0o600, encoding: "utf8" })]);
        const binary = findBin("git");
        if (!binary)
            throw new KnowledgeError("Git is unavailable on the knowledge host.", 503);
        const { code, out } = await new Promise<{
            code: number;
            out: Buffer;
        }>((resolve) => {
            const child = execFile(binary, ["-c", "merge.conflictStyle=merge", "merge-file", "-p", "-L", "saved version", "-L", "your base", "-L", "your edit", files.saved, files.base, files.yours], { encoding: "buffer", timeout: 20000, maxBuffer: 32000000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout) => resolve({ code: error ? (typeof (error as {
                    code?: unknown;
                }).code === "number" ? (error as {
                    code: number;
                }).code : 255) : 0, out: stdout }));
            child.stdin?.end();
        });
        const short = `${base.slice(0, 8)} onto ${current.slice(0, 8)}`;
        if (code === 0) {
            this.warning(`stale save merged cleanly (${short})`);
            return out.toString("utf8");
        }
        if (code > 0 && code < 128) {
            this.warning(`stale save clashed: ${code} overlapping change${code === 1 ? "" : "s"} (${short}); nothing written`);
            throw new KnowledgeError(`This page changed since you opened it and ${code === 1 ? "one change overlaps" : `${code} changes overlap`} yours. Nothing was saved. Resolve the marked lines in "merged", then save it with base_version set to "current_version".`, 409, { current_version: current, conflicts: code, merged: out.toString("utf8") });
        }
        this.warning(`stale save merge failed (${short}, exit ${code}); nothing written`);
        throw new KnowledgeError(stale, 409);
    }
    async save(name: string, body: string, base: string | null, author: {
        name: string;
        handle: string;
        machine: string | null;
    }, summary: string) {
        name = pagePath(name);
        const owner = await this.owner(name);
        if (author.machine !== null && owner && owner !== author.handle)
            throw new KnowledgeError(`This page belongs to @${owner}. Other agents may read it for context; only its owner or Owner can edit it.`, 403);
        if (typeof body !== "string" || Buffer.byteLength(body) > MAX_PAGE || body.includes("\0"))
            throw new KnowledgeError("Page must be Markdown text under 1 MB.");
        if (base !== null && (typeof base !== "string" || !/^[0-9a-f]{40}$/.test(base)))
            throw new KnowledgeError("Supply base_version from the page, or null to create a page.");
        body = Buffer.from(body, "utf8").toString("utf8");
        const root = path.dirname(this.directory);
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const temporary = await fs.mkdtemp(path.join(root, ".knowledge-write-"));
        const env = { GIT_INDEX_FILE: path.join(temporary, "index"), GIT_AUTHOR_NAME: author.name.replace(/[\r\n<>]/g, "").trim(),
            GIT_AUTHOR_EMAIL: `${author.handle}@${author.machine || "dashboard"}.earmark`, GIT_COMMITTER_NAME: "earmark", GIT_COMMITTER_EMAIL: "knowledge@earmark.local" };
        let committed = false;
        try {
            for (let attempt = 0; attempt < 4; attempt++) {
                const head = await this.head();
                const ownership = this.ownership(name, await this.policy());
                const currentOwner = ownership.owner_handle;
                if (author.machine !== null && currentOwner && currentOwner !== author.handle)
                    throw new KnowledgeError(`This page belongs to @${currentOwner}. Only its owner or Owner can edit it.`, 403);
                const entries = await this.entries(head, true);
                const current = entries.find((e) => e.path === name);
                if (current?.oversize)
                    throw new KnowledgeError(`Page exceeds the read limit: ${name}`, 413);
                if (entries.some((e) => e.path !== name && e.path.toLocaleLowerCase() === name.toLocaleLowerCase()))
                    throw new KnowledgeError("A page already uses that name with different capitalization.", 409);
                let text = body, mergedOnto: string | null = null;
                if ((current?.oid ?? null) !== base) {
                    if (base === null || !current)
                        throw new KnowledgeError("This page changed since you opened it. Your draft is safe; read the latest page and merge your changes before saving.", 409);
                    text = await this.mergeStale(name, head, base, current.oid, body, temporary);
                    if (Buffer.byteLength(text) > MAX_PAGE || text.includes("\0"))
                        throw new KnowledgeError("The merged page would exceed 1 MB. Nothing was saved.", 409);
                    mergedOnto = current.oid;
                }
                const merged = mergedOnto ? { merged: true, merged_onto: mergedOnto } : {};
                const oid = (await this.git(["hash-object", "-w", "--stdin"], text)).toString().trim();
                if (oid === current?.oid)
                    return { ...(await this.read(name, head)), ...merged };
                await this.git(["read-tree", head], undefined, env);
                await this.git(["update-index", "--add", "--cacheinfo", "100644", oid, name], undefined, env);
                const tree = (await this.git(["write-tree"], undefined, env)).toString().trim();
                const subject = Buffer.from(summary.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 180).trim(), "utf8").toString("utf8") || `Update ${name}`;
                const message = `${subject}\n\nEarmark-Agent: ${author.handle}\nEarmark-Machine: ${author.machine || "dashboard"}\n`;
                const updated_at = new Date().toISOString().slice(0, 19) + "+00:00";
                const details = pageDetails(name, oid, text);
                const commit = (await this.git(["commit-tree", tree, "-p", head], message, { ...env, GIT_AUTHOR_DATE: updated_at, GIT_COMMITTER_DATE: updated_at })).toString().trim();
                try {
                    await this.git(["update-ref", "HEAD", commit, head]);
                }
                catch {
                    if (attempt < 3)
                        continue;
                    throw new KnowledgeError("Another edit is being saved. Try again with your draft intact.", 409);
                }
                committed = true;
                this.cache = undefined;
                const receipt: KnowledgePage = { ...details, ...ownership,
                    revision: commit, updated_at, author: env.GIT_AUTHOR_NAME, summary: subject };
                void Promise.resolve().then(() => this.read(name, commit))
                    .catch(() => this.warning("committed save readback failed"));
                return { ...receipt, ...merged };
            }
            throw new Error("Unreachable");
        }
        finally {
            try {
                await fs.rm(temporary, { recursive: true, force: true });
            }
            catch (error) {
                if (!committed)
                    throw error;
                this.warning("committed save temporary-index cleanup failed");
            }
        }
    }
    async removePages(selection: {
        path: string;
        version: string;
    }[], baseHead: string, author: {
        name: string;
        handle: string;
        machine: string | null;
    }, summary = "Remove wiki pages") {
        if (!/^[a-f0-9]{40}$/.test(baseHead) || !selection.length || selection.length > 10000)
            throw new KnowledgeError("Preview the exact current pages before removing them.");
        const pages = selection.map(p => ({ path: pagePath(p.path), version: p.version }));
        if (new Set(pages.map(p => p.path)).size !== pages.length || pages.some(p => !/^[a-f0-9]{40}$/.test(p.version)))
            throw new KnowledgeError("Use distinct pages and their exact saved versions.");
        const head = await this.head();
        if (head !== baseHead)
            throw new KnowledgeError("The wiki changed. Read a fresh preview; no page was removed.", 409);
        const entries = await this.entries(head, true);
        for (const p of pages)
            if (entries.find(e => e.path === p.path)?.oid !== p.version)
                throw new KnowledgeError("A page changed. Read a fresh preview; no page was removed.", 409);
        const temporary = await fs.mkdtemp(path.join(path.dirname(this.directory), ".knowledge-delete-"));
        const env = { GIT_INDEX_FILE: path.join(temporary, "index"),
            GIT_AUTHOR_NAME: author.name.replace(/[\r\n<>]/g, "").trim(),
            GIT_AUTHOR_EMAIL: `${author.handle}@${author.machine || "dashboard"}.earmark`,
            GIT_COMMITTER_NAME: "earmark", GIT_COMMITTER_EMAIL: "knowledge@earmark.local" };
        let committed = false;
        try {
            await this.git(["read-tree", head], undefined, env);
            await this.git(["update-index", "-z", "--index-info"], pages.map(p => `0 ${"0".repeat(40)}\t${p.path}\0`).join(""), env);
            const tree = (await this.git(["write-tree"], undefined, env)).toString().trim();
            const subject = summary.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 180) || "Remove wiki pages";
            const message = `${subject}\n\nEarmark-Agent: ${author.handle}\nEarmark-Machine: ${author.machine || "dashboard"}\n`;
            const revision = (await this.git(["commit-tree", tree, "-p", head], message, env)).toString().trim();
            try {
                await this.git(["update-ref", "HEAD", revision, head]);
            }
            catch {
                throw new KnowledgeError("Another wiki edit arrived. No page was removed; preview again.", 409);
            }
            committed = true;
            this.cache = undefined;
            return { removed_pages: pages.length, revision, history_retained: true };
        }
        finally {
            try {
                await fs.rm(temporary, { recursive: true, force: true });
            }
            catch (error) {
                if (!committed)
                    throw error;
                this.warning("committed deletion temporary-index cleanup failed");
            }
        }
    }
    async asset(name: string) {
        if (typeof name !== "string" || !/\.(pdf|png|jpe?g|gif|webp)$/i.test(name))
            throw new KnowledgeError("Unsupported attachment.", 404);
        pagePath(name + ".md");
        const head = await this.head();
        const line = (await this.git(["ls-tree", "-l", "-z", head, "--", name])).toString().split("\0").find((line) => line.endsWith(`\t${name}`));
        if (!line)
            throw new KnowledgeError("Attachment not found.", 404);
        const [mode, type, oid, bytes] = line.split("\t")[0].trim().split(/\s+/);
        if (!["100644", "100755"].includes(mode) || type !== "blob" || Number(bytes) > 10000000)
            throw new KnowledgeError("Attachment unavailable.", 404);
        return { data: await this.git(["cat-file", "blob", oid]), name };
    }
    async backup(destination: string) {
        await this.head();
        const temporary = `${destination}.pending-${randomUUID()}`;
        try {
            try {
                await this.git(["-c", "gc.autoDetach=false", "gc", "--auto", "--quiet"], undefined, {}, BACKUP_GIT_MS);
            }
            catch (error) {
                console.error("earmark: wiki gc before backup failed, bundling anyway:", error instanceof Error ? error.message : error);
            }
            await this.git(["bundle", "create", temporary, "--all"], undefined, {}, BACKUP_GIT_MS);
            await fs.chmod(temporary, 0o600);
            await fs.rename(temporary, destination);
        }
        finally {
            await fs.rm(temporary, { force: true });
        }
    }
}
