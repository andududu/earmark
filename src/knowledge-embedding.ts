import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { DB } from "./db.js";
import { join } from "node:path";
import { EARMARK_DIR } from "./config.js";
export type Embed = (text: string) => Float32Array;
const DIM = 256;
export function localEmbedder(dir = join(EARMARK_DIR, "ask-model")): Embed | undefined {
    function checked(file: string, digest: string) {
        const data = readFileSync(join(dir, file));
        if (createHash("sha256").update(data).digest("hex") !== digest)
            throw Error("unexpected model file");
        return data;
    }
    try {
        const tokenizer = checked("tokenizer.json", "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50"); // gitleaks:allow -- public tokenizer integrity checksum, not a credential.
        const model = checked("model.safetensors", "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2");
        const vocab = new Map<string, number>(Object.entries(JSON.parse(tokenizer.toString()).model.vocab));
        const offset = 8 + Number(model.readBigUInt64LE());
        const vectors = new Float32Array(model.buffer, model.byteOffset + offset, vocab.size * DIM);
        return text => {
            const sum = new Float32Array(DIM);
            for (const word of text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? []) {
                if (word.length > 60)
                    continue;
                const ids: number[] = [];
                for (let start = 0; start < word.length;) {
                    let end = word.length, id: number | undefined;
                    while (end > start) {
                        id = vocab.get((start ? "##" : "") + word.slice(start, end));
                        if (id !== undefined)
                            break;
                        end--;
                    }
                    if (id === undefined) {
                        ids.length = 0;
                        break;
                    }
                    ids.push(id);
                    start = end;
                }
                for (const id of ids)
                    for (let i = 0; i < DIM; i++)
                        sum[i] += vectors[id * DIM + i];
            }
            const norm = Math.sqrt(sum.reduce((n, v) => n + v * v, 0));
            if (norm)
                for (let i = 0; i < DIM; i++)
                    sum[i] /= norm;
            return sum;
        };
    }
    catch {
        return undefined;
    }
}
type Chunk = {
    start: number;
    end: number;
    vector: Float32Array;
};
function chunks(body: string, embed: Embed, context: string) {
    const out: Chunk[] = [];
    let section = 0, heading = "";
    const add = (end: number) => {
        for (let at = section; at < end; at += 320) {
            const limit = Math.min(end, at + 400);
            const text = body.slice(at, limit);
            if (text.trim())
                out.push({ start: at, end: limit, vector: embed(context + (at === section ? "" : heading + "\n") + text) });
            if (limit === end)
                break;
        }
    };
    for (const h of body.matchAll(/^ {0,3}#{1,6}[ \t]+(.+)$/gm)) {
        add(h.index!);
        section = h.index!;
        heading = h[1].slice(0, 100);
    }
    add(body.length);
    return out;
}
export class PassageIndex {
    private wiki = new WeakMap<object, Chunk[]>();
    private mail = new Map<number, {
        digest: string;
        chunks: Chunk[];
    }>();
    private lastYield = performance.now();
    private pending = new Map<string, Buffer>();
    private used = new Set<string>();
    constructor(readonly embed: Embed, private cache?: DB, private pause?: string) {
        cache?.exec("CREATE TABLE IF NOT EXISTS vectors (digest TEXT PRIMARY KEY, data BLOB NOT NULL)");
    }
    private load(key: string, body: string, context = "") {
        this.used.add(key);
        const saved = this.cache?.prepare("SELECT data FROM vectors WHERE digest=?").get(key) as {
            data: Buffer;
        } | undefined;
        const stride = DIM + 2;
        if (saved && saved.data.length % (4 * stride) === 0) {
            const data = new Float32Array(saved.data.buffer, saved.data.byteOffset, saved.data.length / 4);
            const out: Chunk[] = [];
            for (let i = 0; i < data.length; i += stride)
                out.push({ start: data[i], end: data[i + 1], vector: data.subarray(i + 2, i + stride) });
            return out;
        }
        const result = chunks(body, this.embed, context);
        if (this.cache) {
            const data = new Float32Array(result.length * stride);
            result.forEach(({ start, end, vector }, i) => {
                data[i * stride] = start;
                data[i * stride + 1] = end;
                data.set(vector, i * stride + 2);
            });
            this.pending.set(key, Buffer.from(data.buffer));
        }
        return result;
    }
    private flush() {
        if (!this.cache || !this.pending.size)
            return;
        const put = this.cache.prepare("INSERT OR REPLACE INTO vectors VALUES(?,?)");
        this.cache.transaction(() => { for (const [k, data] of this.pending)
            put.run(k, data); })();
        this.pending.clear();
    }
    async checkpoint() {
        if (performance.now() - this.lastYield < 30)
            return;
        const busy = this.pending.size > 0;
        this.flush();
        if (this.pause && existsSync(this.pause))
            throw new Error("index paused");
        if (busy)
            await sleep(35);
        this.lastYield = performance.now();
    }
    page(page: {
        body: string;
        version: string;
    }, title = "") {
        const context = title ? title.slice(0, 400) + "\n" : "";
        const key = "wiki:" + createHash("sha256").update(context).update(page.version).digest("hex");
        this.used.add(key);
        let hit = this.wiki.get(page);
        if (!hit) {
            hit = this.load(key, page.body, context);
            this.wiki.set(page, hit);
        }
        return hit;
    }
    message(id: number, body: string) {
        const digest = "mail:" + createHash("sha256").update(body).digest("hex");
        this.used.add(digest);
        let entry = this.mail.get(id);
        if (entry?.digest !== digest) {
            entry = { digest, chunks: this.load(digest, body) };
            this.mail.set(id, entry);
        }
        return entry.chunks;
    }
    prune(ids: Set<number>) {
        this.flush();
        for (const id of this.mail.keys())
            if (!ids.has(id))
                this.mail.delete(id);
        if (this.cache) {
            const drop = this.cache.prepare("DELETE FROM vectors WHERE digest=?");
            const old = this.cache.prepare("SELECT digest FROM vectors").pluck().all() as string[];
            this.cache.transaction(() => { for (const k of old)
                if (!this.used.has(k))
                    drop.run(k); })();
        }
        this.used.clear();
    }
}
export function nearest(query: Float32Array, chunks: Chunk[]) {
    let best = 0, start = 0, end = 0;
    for (const chunk of chunks) {
        let dot = 0;
        for (let i = 0; i < query.length; i++)
            dot += chunk.vector[i] * query[i];
        if (dot > best) {
            best = dot;
            start = chunk.start;
            end = chunk.end;
        }
    }
    return { similarity: best, start, end };
}
