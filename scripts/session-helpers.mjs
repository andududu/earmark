import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify, context, readProcessTable, SESSION_VARS } from './kill-guard.mjs';
const toolHosts = new Set(['node_repl', 'codex-code-mode-host']);
function isTool(row) {
    return toolHosts.has(basename(row.comm)) || row.command.includes('/.codex/plugins/');
}
function snapshot(table, caller) {
    const ctx = context(table, caller);
    if (!ctx.harnessPid || ctx.byPid.get(ctx.harnessPid).uid !== ctx.uid)
        throw new Error('no local harness');
    const byParent = new Map();
    for (const row of table) {
        if (!byParent.has(row.ppid))
            byParent.set(row.ppid, []);
        byParent.get(row.ppid).push(row);
    }
    const queue = new Set([ctx.harnessPid]);
    const found = new Map();
    for (const parent of queue) {
        for (const row of byParent.get(parent) ?? []) {
            if (row.pid === ctx.selfPid || row.uid !== ctx.uid || queue.has(row.pid))
                continue;
            if (isTool(row))
                continue;
            if (SESSION_VARS.some(v => row.env[v] && row.env[v] !== ctx.sessions[v]))
                continue;
            if (!ctx.ancestors.has(row.pid)) {
                const request = { tool: 'kill', pids: [row.pid] };
                if (classify({ request }, [row], ctx, null).decision !== 'allow')
                    continue;
                found.set(row.pid, row);
            }
            queue.add(row.pid);
        }
    }
    const [key, extra] = Object.keys(ctx.sessions);
    const id = ctx.sessions[key];
    let protectedCount = 0;
    if (key && !extra && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
        for (const row of byParent.get(1) ?? []) {
            if (row.uid !== ctx.uid || row.env[key] !== id || isTool(row) || ctx.ancestors.has(row.pid))
                continue;
            if (SESSION_VARS.some(v => v !== key && row.env[v]))
                continue;
            const request = { tool: 'kill', pids: [row.pid] };
            const result = classify({ request }, [row], ctx, null);
            if (result.decision === 'allow')
                found.set(row.pid, row);
            else if (result.rows[0]?.verdict === 'protected')
                protectedCount++;
        }
    }
    return { found, protectedCount };
}
function queryPorts(args) {
    const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof'].find(p => existsSync(p));
    return lsof ? spawnSync(lsof, args, { encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024 }) : {};
}
export function listeningPorts(pids, run = queryPorts) {
    const { status, stdout, stderr } = run(['-nP', '-a', '-p', pids.join(','), '-iTCP', '-sTCP:LISTEN', '-Fpn']);
    if (![0, 1].includes(status) || stderr || typeof stdout !== 'string')
        return null;
    const ports = new Map(pids.map(pid => [pid, new Set()]));
    let current;
    for (const line of stdout.split('\n')) {
        if (line.startsWith('p'))
            current = ports.get(Number(line.slice(1)));
        const port = /^n.*:(\d{1,5})$/.exec(line);
        if (port && +port[1] <= 65535)
            current?.add(+port[1]);
    }
    return ports;
}
export function report(caller, read = readProcessTable, listen = listeningPorts) {
    const { found: before, protectedCount } = snapshot(read(), caller);
    const lines = ['Local snapshot only. Keep agent tools, services and anything uncertain. A listing grants no permission to stop a process.',
        'Detached jobs without an exact session match are outside this check.'];
    if (protectedCount)
        lines.push(`Protected session matches skipped: ${protectedCount}.`);
    if (!before.size)
        return [...lines, 'No eligible processes seen.'].join('\n');
    const ids = [...before.keys()].slice(0, 100);
    const ports = listen(ids);
    const { found: after } = snapshot(read(), caller);
    if (!ports)
        lines.push('No TCP listener data returned. Ports are unknown.');
    if (before.size > ids.length)
        lines.push('Partial list limited to 100 processes.');
    let detached = false;
    for (const pid of ids) {
        const a = before.get(pid), b = after.get(pid);
        if (!b || a.start !== b.start || a.ppid !== b.ppid || a.command !== b.command || a.comm !== b.comm) {
            lines.push('A process changed or exited during the check. Omitted.');
            continue;
        }
        if (a.ppid === 1 && !detached) {
            lines.push('Detached session matches only. These may be meant to stay. The session ID alone does not prove ownership.');
            detached = true;
        }
        const exe = basename(a.comm);
        const name = /^(?:node|deno|bun|python[0-9.]*|ruby|php|java|sh|bash|zsh|swift|ffmpeg|go|cargo|perl)$/i.test(exe) ? exe : 'other';
        const seen = [...(ports?.get(pid) ?? [])];
        lines.push(`PID ${pid}  ${name}  TCP listeners ${seen.join(', ') || (ports ? 'none seen' : 'unknown')}`);
    }
    return lines.join('\n');
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        if (process.argv.length !== 2)
            throw new Error('no arguments');
        console.log(report({ selfPid: process.pid, uid: process.getuid(), env: process.env, home: process.env.HOME }));
    }
    catch {
        console.error('Session helper check unavailable. Run without arguments inside the original agent session.');
        process.exitCode = 1;
    }
}
