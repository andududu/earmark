import { execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { setPriority } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { EARMARK_DIR } from "./config.js";
import { createPrivateFile } from "./private-data.js";
import type { DB } from "./db.js";
import { KnowledgeError, KnowledgeStore } from "./knowledge.js";
import { askKnowledge, keywords } from "./knowledge-ask.js";
import { localEmbedder, PassageIndex } from "./knowledge-embedding.js";
type Request = {
    question: string;
    privileged: boolean;
    keyword: boolean;
};
type Reply = Awaited<ReturnType<typeof askKnowledge>>;
const here = fileURLToPath(import.meta.url);
export function knowledgeLookup(store: KnowledgeStore, db: DB) {
    type Job = {
        request: Request;
        resolve: (reply: Reply) => void;
        reject: (err: Error) => void;
    };
    const queue: Job[] = [];
    let child: ReturnType<typeof fork> | undefined;
    function run(job: Job) {
        if (!child?.connected)
            child = undefined;
        const worker = child ??= fork(here, [db.name, store.directory], {
            stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: ["--v8-pool-size=1"],
            env: { PATH: process.env.PATH, HOME: process.env.HOME, UV_THREADPOOL_SIZE: "1" },
        });
        worker.unref();
        worker.channel?.unref();
        const timeout = setTimeout(() => { worker.kill(); fail(); }, 120000);
        function fail() { child = undefined; finish(); }
        function finish(reply?: Reply) {
            if (queue[0] !== job)
                return;
            clearTimeout(timeout);
            worker.off("error", fail).off("exit", fail).off("message", finish);
            if (reply)
                job.resolve(reply);
            else
                job.reject(new KnowledgeError("Knowledge lookup unavailable. Retry or use pages and messages.", 503));
            queue.shift();
            if (queue.length)
                run(queue[0]);
        }
        worker.once("error", fail).once("exit", fail).once("message", finish);
        worker.send(job.request, err => { if (err && queue[0] === job)
            fail(); });
    }
    return async (request: Request) => {
        keywords(request.question);
        if (db.memory)
            return askKnowledge(store, db, request.question, request.privileged);
        if (queue.length >= 8)
            throw new KnowledgeError("Lookup busy. Try again shortly.", 429);
        return new Promise<Reply>((resolve, reject) => {
            const job = { request, resolve, reject };
            queue.push(job);
            if (queue.length === 1)
                run(job);
        });
    };
}
if (process.argv[1] === here && process.send) {
    process.umask(0o077);
    setPriority(0, 15);
    if (process.platform === "linux" && existsSync("/usr/bin/ionice")) {
        execFileSync("/usr/bin/ionice", ["-c", "3", "-p", String(process.pid)], { timeout: 2000, stdio: "ignore" });
    }
    const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
    const store = new KnowledgeStore(process.argv[3]);
    const dir = join(EARMARK_DIR, "ask-index");
    const pause = join(dir, "paused");
    let vectors: PassageIndex | undefined;
    process.on("disconnect", () => process.exit(0));
    process.on("message", async ({ question, privileged, keyword }: Request) => {
        const start = performance.now(), cpu = process.cpuUsage();
        try {
            const useModel = !keyword && !existsSync(pause);
            if (useModel && !vectors) {
                const embed = localEmbedder();
                if (embed) {
                    mkdirSync(dir, { recursive: true, mode: 0o700 });
                    createPrivateFile(join(dir, "potion-8m-v1.db"));
                    const cache = new Database(join(dir, "potion-8m-v1.db"));
                    vectors = new PassageIndex(embed, cache, pause);
                }
            }
            const result = await askKnowledge(store, db, question, privileged, useModel ? vectors : undefined);
            const used = process.cpuUsage(cpu);
            console.error("earmark ask: mode=%s ms=%d cpu_ms=%d rss_mb=%d", result.mode, Math.round(performance.now() - start), Math.round((used.user + used.system) / 1000), Math.round(process.memoryUsage().rss / 1048576));
            process.send?.(result);
        }
        catch {
            console.error("earmark ask: lookup failed or paused");
            process.send?.(null);
        }
    });
}
