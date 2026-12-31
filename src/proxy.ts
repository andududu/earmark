import { diagnosticStatus } from "../scripts/diagnostic-text.mjs";
import http from "node:http";
import { randomUUID } from "node:crypto";
import type { Sink } from "./collector.js";
import type { UsageEvent } from "./types.js";
const TARGETS: Record<string, string> = {
    anthropic: "https://api.anthropic.com",
    openai: "https://api.openai.com",
};
export interface ProxyOptions {
    port: number;
    target: "anthropic" | "openai";
    label: string;
    machineName: string;
    sink: Sink;
}
export function startProxy(opts: ProxyOptions): http.Server {
    const base = TARGETS[opts.target];
    const HARNESS_UA = /claude-cli|claude-code|codex/i;
    let warnedHarness = false;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            const label = (req.headers["x-earmark-project"] as string | undefined)?.trim() || opts.label;
            const isHarness = HARNESS_UA.test(String(req.headers["user-agent"] ?? ""));
            if (isHarness && !warnedHarness) {
                warnedHarness = true;
                console.log("earmark proxy: harness traffic detected (claude-code/codex UA) — forwarding but NOT metering it; the log collectors already cover it.");
            }
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (["host", "connection", "content-length", "x-earmark-project"].includes(k))
                    continue;
                if (typeof v === "string")
                    headers[k] = v;
            }
            let upstream: Response;
            try {
                upstream = await fetch(base + (req.url ?? "/"), {
                    method: req.method,
                    headers,
                    body: chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined,
                });
            }
            catch (e) {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "earmark proxy: upstream unreachable", upstream_status: diagnosticStatus(e) }));
                return;
            }
            const resHeaders: Record<string, string> = {};
            upstream.headers.forEach((v, k) => {
                if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k))
                    resHeaders[k] = v;
            });
            res.writeHead(upstream.status, resHeaders);
            const isSse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
            let captured = "";
            const CAP = 4 * 1024 * 1024;
            if (upstream.body) {
                const reader = upstream.body.getReader();
                const dec = new TextDecoder();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    res.write(Buffer.from(value));
                    if (captured.length < CAP)
                        captured += dec.decode(value, { stream: true });
                }
            }
            res.end();
            if (!isHarness && upstream.status >= 200 && upstream.status < 300) {
                try {
                    const ev = parseUsage(opts.target, isSse, captured, label);
                    if (ev)
                        await report(opts, label, ev);
                }
                catch (e) {
                    console.error(`earmark proxy: usage parse failed${diagnosticStatus(e) ? ` (HTTP ${diagnosticStatus(e)})` : ""}; response details withheld`);
                }
            }
        });
    });
    server.listen(opts.port, "127.0.0.1", () => {
        console.log(`earmark proxy → ${base} on http://127.0.0.1:${opts.port} (label: ${opts.label})`);
        console.log(opts.target === "anthropic"
            ? `  use: ANTHROPIC_BASE_URL=http://127.0.0.1:${opts.port}`
            : `  use: OPENAI_BASE_URL=http://127.0.0.1:${opts.port}/v1`);
    });
    return server;
}
function parseUsage(target: string, isSse: boolean, body: string, label: string): UsageEvent | null {
    let model = "unknown";
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheW5m = 0;
    let cacheW1h = 0;
    let cachedInput = 0;
    let reasoning = 0;
    let found = false;
    const applyAnthropic = (u: any, m?: string) => {
        if (!u)
            return;
        found = true;
        if (m)
            model = m;
        input = u.input_tokens ?? input;
        output = u.output_tokens ?? output;
        cacheRead = u.cache_read_input_tokens ?? cacheRead;
        const cc = u.cache_creation;
        if (cc) {
            cacheW5m = cc.ephemeral_5m_input_tokens ?? 0;
            cacheW1h = cc.ephemeral_1h_input_tokens ?? 0;
        }
        else if (u.cache_creation_input_tokens) {
            cacheW5m = u.cache_creation_input_tokens;
        }
    };
    const applyOpenai = (u: any, m?: string) => {
        if (!u)
            return;
        found = true;
        if (m)
            model = m;
        input = u.prompt_tokens ?? u.input_tokens ?? input;
        output = u.completion_tokens ?? u.output_tokens ?? output;
        cachedInput = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? cachedInput;
        reasoning = u.completion_tokens_details?.reasoning_tokens ?? reasoning;
    };
    if (isSse) {
        for (const line of body.split("\n")) {
            if (!line.startsWith("data:"))
                continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]")
                continue;
            let d: any;
            try {
                d = JSON.parse(payload);
            }
            catch {
                continue;
            }
            if (target === "anthropic") {
                if (d.type === "message_start")
                    applyAnthropic(d.message?.usage, d.message?.model);
                if (d.type === "message_delta")
                    applyAnthropic(d.usage);
            }
            else {
                if (d.usage)
                    applyOpenai(d.usage, d.model);
            }
        }
    }
    else {
        let d: any;
        try {
            d = JSON.parse(body);
        }
        catch {
            return null;
        }
        if (target === "anthropic")
            applyAnthropic(d.usage, d.model);
        else
            applyOpenai(d.usage, d.model);
    }
    if (!found)
        return null;
    const day = new Date().toISOString().slice(0, 10);
    return {
        key: `api:${randomUUID()}`,
        sessionKey: `api:${label}:${day}`,
        ts: new Date().toISOString(),
        harness: "api",
        model,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheW5mTokens: cacheW5m,
        cacheW1hTokens: cacheW1h,
        cachedInputTokens: cachedInput,
        reasoningTokens: reasoning,
        sidechain: false,
    };
}
async function report(opts: ProxyOptions, label: string, ev: UsageEvent) {
    const day = new Date().toISOString().slice(0, 10);
    await opts.sink({
        machineName: opts.machineName,
        events: [ev],
        sessions: [
            {
                sessionKey: `api:${label}:${day}`,
                harness: "api",
                sessionUuid: `${label}:${day}`,
                cwd: `api:${label}`,
                gitRemote: null,
                gitBranch: null,
                title: `API · ${label}`,
                firstPrompt: null,
                promptSamples: [],
                prompts: [],
                startedAt: ev.ts,
                lastAt: ev.ts,
                modelMain: ev.model,
            },
        ],
    });
}
