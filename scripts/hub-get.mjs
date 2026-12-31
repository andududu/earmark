#!/usr/bin/env node
import fs from 'node:fs/promises';
import { enrolledHub } from './enrolled-hub.mjs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
export class Refused extends Error {
}
export function checkPath(p) {
    if (typeof p !== 'string' || p.length > 2048)
        throw new Refused('give one path, at most 2048 characters');
    const pathname = p.split('?')[0];
    if (!(pathname === '/llms.txt' || pathname.startsWith('/api/v1/')))
        throw new Refused('path must be /llms.txt or start with /api/v1/');
    if (/[\s#\\\x00-\x1f\x7f]/.test(p))
        throw new Refused('path has a disallowed character');
    if (/\/\/|(^|\/)\.\.?(\/|$)|%2e|%2f/i.test(pathname))
        throw new Refused('path has a disallowed segment');
    return p;
}
export async function hubGet(p, io = {}) {
    const home = io.home ?? os.homedir();
    const fetchImpl = io.fetch ?? fetch;
    checkPath(p);
    let config;
    try {
        config = JSON.parse(await fs.readFile(path.join(home, '.earmark', 'config.json'), 'utf8'));
    }
    catch {
        throw new Refused('cannot read ~/.earmark/config.json');
    }
    let base;
    try {
        base = enrolledHub(config);
    }
    catch {
        throw new Refused('configured hub requires HTTPS outside loopback and an origin without credentials');
    }
    if (typeof config.hub?.token !== 'string' || !config.hub.token)
        throw new Refused('~/.earmark/config.json has no hub token');
    const res = await fetchImpl(base + p, {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(io.timeoutMs ?? 20000),
        headers: { authorization: `Bearer ${config.hub.token}` },
    });
    return { status: res.status, ok: res.ok, body: await res.text() };
}
async function main() {
    const args = process.argv.slice(2);
    if (args.length !== 1) {
        process.stderr.write('usage: hub-get.mjs </llms.txt | /api/v1/...>\n');
        return 2;
    }
    try {
        const r = await hubGet(args[0]);
        process.stdout.write(r.body);
        if (!r.ok)
            process.stderr.write(`hub-get: HTTP ${r.status}\n`);
        return r.ok ? 0 : 1;
    }
    catch (e) {
        if (e instanceof Refused) {
            process.stderr.write(`hub-get: refused: ${e.message}\n`);
            return 2;
        }
        process.stderr.write(`hub-get: ${e?.name ?? 'error'}\n`);
        return 1;
    }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
    process.exitCode = await main();
