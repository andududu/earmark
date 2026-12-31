#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { diagnosticText } from './diagnostic-text.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const EXIT = { OK: 0, NO_MATCH: 1, PROTECTED: 2, SCOPE: 3, COUNT: 4, REQUEST: 5, FLAGS: 64, INTERNAL: 70 };
export const MAX_TARGETS = 5;
export const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'];
const LOG_ROTATE_BYTES = 1024 * 1024;
const MIN_REASON = 10;
const TERM_FORMS = new Set(['-TERM', '-15', '-SIGTERM']);
const BROAD = ['node', 'claude', 'codex', 'opencode', 'openclaw', 'tmux', 'earmark', 'cli.js', 'dist/cli.js',
    'launchd', 'sshd', 'zsh', 'bash', 'sh', 'python', 'python3'];
const tooBroad = name => BROAD.includes(name) || /^[a-z]{1,5}$/.test(name) || name.endsWith('-host');
const INFRA_NAMES = new Set(['tmux', 'launchd', 'sshd', 'windowserver', 'loginwindow', 'systemd', 'init']);
const HARNESS_NAMES = new Set(['claude', 'claude.js', 'codex', 'codex.js', 'opencode', 'openclaw']);
const KILLS_API = 'stop an agent through Resident and the kills API (POST /api/v1/ledger/kills); for your own scratch tmux use your own -L socket';
const fail = (code, reason) => ({ error: { code, reason } });
const base = p => path.basename(String(p || ''));
export function parseGuardArgs(argv) {
    const opts = { dryRun: false, json: false, override: null };
    let i = 0;
    for (; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') {
            i++;
            break;
        }
        if (!a.startsWith('--'))
            break;
        if (a === '--dry-run')
            opts.dryRun = true;
        else if (a === '--json')
            opts.json = true;
        else if (a === '--override') {
            if (i + 1 >= argv.length)
                return fail(EXIT.FLAGS, '--override needs a reason');
            opts.override = argv[++i];
        }
        else if (a.startsWith('--override='))
            opts.override = a.slice('--override='.length);
        else if (a === '--help' || a === '-h')
            return { help: true };
        else
            return fail(EXIT.FLAGS, 'unknown guard flag');
    }
    if (opts.override != null && opts.override.trim().length < MIN_REASON)
        return fail(EXIT.REQUEST, `an override needs a reason of at least ${MIN_REASON} characters`);
    return { opts, words: argv.slice(i) };
}
function signalWord(word, next) {
    if (TERM_FORMS.has(word))
        return { ok: true, used: 1 };
    if (word === '-s' || word === '--signal') {
        const s = String(next || '').toUpperCase().replace(/^SIG/, '');
        return s === 'TERM' || s === '15' ? { ok: true, used: 2 } : { bad: 'non-TERM or missing signal' };
    }
    if (/^-(SIG)?[A-Z]+[0-9]*$/.test(word) || /^-[0-9]+$/.test(word))
        return { bad: 'non-TERM signal' };
    return null;
}
export function parseRequest(words) {
    if (!words.length)
        return fail(EXIT.REQUEST, 'nothing to do: give pkill, killall or kill and its arguments');
    for (const w of words) {
        if (/[\n\r;|&`<>]|\$\(|\$\{|\$[A-Za-z_]/.test(w))
            return fail(EXIT.REQUEST, 'pass literal values; the guard runs no shell (no ;, |, $(...), $VAR or newlines)');
    }
    let ws = [...words];
    if (ws[0] === 'command' || ws[0] === 'builtin')
        ws = ws.slice(1);
    const tool = base(ws[0]);
    if (['sudo', 'doas', 'env', 'xargs', 'nohup', 'timeout'].includes(tool))
        return fail(EXIT.REQUEST, `no wrappers (${tool}): give the kill request itself`);
    if (tool === 'tmux' || ws.some(w => /^kill-(server|session|pane|window)$/.test(w)))
        return fail(EXIT.REQUEST, KILLS_API);
    if (tool === 'pgrep')
        return fail(EXIT.REQUEST, 'pgrep is read-only; run it directly');
    if (tool === 'osascript')
        return fail(EXIT.REQUEST, 'quitting apps is not a kill-guard request');
    const args = ws.slice(1);
    if (tool === 'kill')
        return parseKill(args);
    if (tool === 'pkill')
        return parsePkill(args);
    if (tool === 'killall')
        return parseKillall(args);
    return fail(EXIT.REQUEST, 'unsupported command: use pkill, killall or kill');
}
function parseKill(args) {
    const pids = [];
    let opts = true;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (opts && a === '--') {
            opts = false;
            continue;
        }
        if (opts && a.startsWith('-') && !/^-[0-9]+$/.test(a) || opts && TERM_FORMS.has(a)) {
            const s = signalWord(a, args[i + 1]);
            if (s?.ok) {
                i += s.used - 1;
                continue;
            }
            if (s?.bad)
                return fail(EXIT.REQUEST, `TERM only (${s.bad} refused)`);
            return fail(EXIT.REQUEST, 'kill option not supported');
        }
        if (opts && /^-[0-9]+$/.test(a)) {
            return fail(EXIT.REQUEST, a === '-1' ? 'kill -1 means every process: refused' : 'TERM only (non-TERM signal refused)');
        }
        if (/^-[0-9]+$/.test(a))
            return fail(EXIT.REQUEST, 'process groups (negative pids) are refused');
        if (a === '0')
            return fail(EXIT.REQUEST, 'kill 0 means your whole process group: refused');
        if (a.startsWith('%'))
            return fail(EXIT.REQUEST, 'job specs are not pids');
        if (!/^[1-9][0-9]{0,9}$/.test(a))
            return fail(EXIT.REQUEST, 'not a valid pid');
        pids.push(Number(a));
    }
    if (!pids.length)
        return fail(EXIT.REQUEST, 'kill needs at least one pid');
    return { request: { tool: 'kill', pids: [...new Set(pids)] } };
}
function parsePkill(args) {
    const req = { tool: 'pkill', full: false, exact: false, icase: false, pick: null, pattern: null };
    let opts = true;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (opts && a === '--') {
            opts = false;
            continue;
        }
        if (opts && a.startsWith('-') && a.length > 1) {
            const s = signalWord(a, args[i + 1]);
            if (s?.ok) {
                i += s.used - 1;
                continue;
            }
            if (s?.bad)
                return fail(EXIT.REQUEST, `TERM only (${s.bad} refused)`);
            if (/^-[fxino]+$/.test(a)) {
                for (const c of a.slice(1)) {
                    if (c === 'f')
                        req.full = true;
                    else if (c === 'x')
                        req.exact = true;
                    else if (c === 'i')
                        req.icase = true;
                    else {
                        if (req.pick && req.pick !== c)
                            return fail(EXIT.REQUEST, 'give -n or -o, not both');
                        req.pick = c;
                    }
                }
                continue;
            }
            return fail(EXIT.REQUEST, 'pkill option is refused (no user, group, parent, session or terminal scoping, no -v)');
        }
        if (req.pattern != null)
            return fail(EXIT.REQUEST, 'exactly one pattern, and nothing after it');
        req.pattern = a;
    }
    if (req.pattern == null)
        return fail(EXIT.REQUEST, 'pkill needs a pattern');
    const p = req.pattern;
    if (p.trim().length < 4)
        return fail(EXIT.REQUEST, 'pattern too short (4 characters at least)');
    let re;
    try {
        re = new RegExp(req.exact ? `^(?:${p})$` : p, req.icase ? 'i' : '');
    }
    catch {
        return fail(EXIT.REQUEST, 'pattern does not compile');
    }
    if (re.test(''))
        return fail(EXIT.REQUEST, 'pattern matches everything');
    const bare = p.replace(/^\^|\$$/g, '').toLowerCase();
    if (tooBroad(bare))
        return fail(EXIT.REQUEST, `"${p}" is too broad: it matches the hub, harnesses or every agent; use a pattern unique to your process`);
    return { request: req, re };
}
function parseKillall(args) {
    const names = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('-')) {
            const s = signalWord(a, args[i + 1]);
            if (s?.ok && a !== '-s') {
                i += s.used - 1;
                continue;
            }
            if (s?.bad && a !== '-s')
                return fail(EXIT.REQUEST, `TERM only (${s.bad} refused)`);
            return fail(EXIT.REQUEST, 'killall option is refused (no -u, -m, -t or other scoping)');
        }
        names.push(a);
    }
    if (!names.length)
        return fail(EXIT.REQUEST, 'killall needs a process name');
    for (const n of names)
        if (tooBroad(n.toLowerCase()))
            return fail(EXIT.REQUEST, `killall ${n} is too broad`);
    return { request: { tool: 'killall', names } };
}
const LSTART = String.raw `([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})`;
const ROW_RE = new RegExp(String.raw `^\s*(\d+)\s+(\d+)\s+(\d+)\s+${LSTART}\s+(.*)$`);
const CMD_RE = new RegExp(String.raw `^\s*(\d+)\s+${LSTART}\s(.*)$`);
const norm = s => s.replace(/\s+/g, ' ');
function parseLines(text, re, what, lenient = false) {
    const out = new Map();
    for (const line of text.split('\n')) {
        if (!line.trim())
            continue;
        const m = re.exec(line);
        if (!m && lenient)
            continue;
        if (!m)
            throw new Error(`unparsable ps ${what} line`);
        out.set(Number(m[1]), m);
    }
    if (!out.size)
        throw new Error(`empty ps ${what} output`);
    return out;
}
function envFrom(text) {
    const env = {};
    for (const v of SESSION_VARS) {
        const m = new RegExp(String.raw `(?:^|\s)${v}=(\S+)`).exec(text);
        if (m)
            env[v] = m[1];
    }
    return env;
}
export function buildTable({ rows, commands, environments, platform, readEnviron }) {
    const r = parseLines(rows, ROW_RE, 'table');
    const c = parseLines(commands, CMD_RE, 'command');
    const e = platform === 'darwin' ? parseLines(environments, CMD_RE, 'environment', true) : null;
    const table = [];
    for (const [pid, m] of r) {
        const start = norm(m[4]);
        const cm = c.get(pid);
        if (!cm || norm(cm[2]) !== start)
            continue;
        const command = cm[3];
        let env = {};
        if (e) {
            const em = e.get(pid);
            if (em && norm(em[2]) === start && em[3].startsWith(command))
                env = envFrom(em[3].slice(command.length));
        }
        else if (readEnviron) {
            try {
                const raw = readEnviron(pid);
                env = envFrom(raw.split('\0').join(' '));
            }
            catch {
                env = {};
            }
        }
        table.push({ pid, ppid: Number(m[2]), uid: Number(m[3]), start, comm: m[5], command, env });
    }
    return table;
}
export function readProcessTable({ exec = defaultExec, platform = process.platform, readEnviron = linuxEnviron } = {}) {
    const fmt = ['-A', '-ww', '-o'];
    const rows = exec('ps', [...fmt, 'pid=,ppid=,uid=,lstart=,comm=']);
    const commands = exec('ps', [...fmt, 'pid=,lstart=,command=']);
    const environments = platform === 'darwin' ? exec('ps', ['-E', ...fmt, 'pid=,lstart=,command=']) : null;
    return buildTable({ rows, commands, environments, platform, readEnviron });
}
export function readOne(pid, { exec = defaultExec } = {}) {
    let out;
    try {
        out = exec('ps', ['-ww', '-o', 'pid=,lstart=,command=', '-p', String(pid)]);
    }
    catch {
        return null;
    }
    const m = CMD_RE.exec(out.split('\n').find(l => l.trim()) || '');
    return m && Number(m[1]) === pid ? { start: norm(m[2]), command: m[3] } : null;
}
function psPath() { for (const p of ['/bin/ps', '/usr/bin/ps'])
    if (fs.existsSync(p))
        return p; return 'ps'; }
function defaultExec(cmd, args) {
    const bin = cmd === 'ps' ? psPath() : cmd;
    return execFileSync(bin, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
}
function linuxEnviron(pid) { return fs.readFileSync(`/proc/${pid}/environ`, 'latin1'); }
function isHarness(row) {
    const name = base(row.comm).toLowerCase();
    if (HARNESS_NAMES.has(name) || /^\d+\.\d+\.\d+/.test(name))
        return true;
    const argv = row.command.split(/\s+/).slice(0, 2).map(w => base(w).toLowerCase());
    return argv.some(w => HARNESS_NAMES.has(w));
}
function protectedReason(row, ctx) {
    if (row.pid <= 1 || row.ppid === 0)
        return 'system process';
    if (row.uid !== ctx.uid)
        return 'another user\'s process';
    const name = base(row.comm).toLowerCase();
    if (name === 'tmux' || /^tmux\b/.test(base(row.command.split(' ')[0])))
        return 'a tmux server or client';
    if (INFRA_NAMES.has(name))
        return `infrastructure (${name})`;
    if (isHarness(row))
        return 'an agent harness';
    if (/\/dist\/cli\.js\b/.test(row.command))
        return 'the earmark daemon';
    if (/\.app(?:\/|\s|$)|\s[\w-]+\.app|[a-z0-9_]-host/i.test(row.command) || name.endsWith('-host'))
        return 'application bundle or host process';
    return null;
}
function appReason(row, home) {
    if (row.ppid === 1)
        return 'started by launchd (a service or app, not an agent job)';
    const exe = row.comm.startsWith('/') ? row.comm : row.command.split(' ')[0];
    if (!exe.startsWith('/'))
        return 'no readable executable path';
    if (/\.app\/Contents\//.test(row.command.slice(0, 300)) || /\.app\/Contents\//.test(row.comm))
        return 'an app (only its starter may stop it)';
    if (exe.startsWith('/usr/') && !exe.startsWith('/usr/local/'))
        return 'a system binary under /usr/';
    for (const pre of ['/System/', '/Library/', '/Applications/', path.join(home, 'Applications') + '/']) {
        if (exe.startsWith(pre))
            return `a system or app binary under ${pre}`;
    }
    return null;
}
function ownership(row, ctx) {
    for (const v of SESSION_VARS)
        if (ctx.sessions[v] && row.env[v] === ctx.sessions[v])
            return `yours (${v})`;
    if (SESSION_VARS.some(v => row.env[v]))
        return null;
    if (ctx.harnessPid) {
        let p = row.ppid, seen = 0;
        while (p > 1 && seen++ < 256) {
            if (p === ctx.harnessPid)
                return 'yours (child of your harness)';
            p = ctx.byPid.get(p)?.ppid ?? 0;
        }
    }
    return null;
}
export function context(table, { selfPid, uid, env, home }) {
    const byPid = new Map(table.map(r => [r.pid, r]));
    if (!byPid.has(selfPid))
        throw new Error('kill-guard is missing from its own process table');
    const ancestors = new Set();
    let harnessPid = null;
    for (let p = byPid.get(selfPid).ppid, n = 0; p > 0 && n < 256; n++) {
        ancestors.add(p);
        const row = byPid.get(p);
        if (!row)
            break;
        if (!harnessPid && isHarness(row))
            harnessPid = p;
        p = row.ppid;
    }
    const sessions = {};
    for (const v of SESSION_VARS)
        if (env[v])
            sessions[v] = env[v];
    return { byPid, ancestors, harnessPid, sessions, selfPid, uid, home };
}
function matches(request, re, table) {
    if (request.tool === 'kill')
        return table.filter(r => request.pids.includes(r.pid));
    if (request.tool === 'killall')
        return table.filter(r => request.names.includes(base(r.comm)));
    return table.filter(r => re.test(request.full ? r.command : base(r.comm)));
}
export function classify(parsed, table, ctx, override) {
    const { request, re } = parsed;
    const found = matches(request, re, table);
    const rows = found.map(r => {
        if (r.pid === ctx.selfPid)
            return { row: r, verdict: 'self', reason: 'kill-guard itself' };
        if (ctx.ancestors.has(r.pid))
            return { row: r, verdict: 'self', reason: 'your own shell, harness or terminal (an ancestor)' };
        const prot = protectedReason(r, ctx);
        if (prot)
            return { row: r, verdict: 'protected', reason: prot };
        const own = ownership(r, ctx);
        if (own)
            return { row: r, verdict: 'owned', reason: own };
        const app = appReason(r, ctx.home);
        if (app)
            return { row: r, verdict: 'foreign-app', reason: `not yours: ${app}` };
        return { row: r, verdict: 'foreign', reason: Object.keys(ctx.sessions).length ? 'not yours (no matching session id in its environment)' : 'not yours (you have no session id to match)' };
    });
    const missing = request.tool === 'kill' ? request.pids.filter(p => !found.some(r => r.pid === p)) : [];
    const res = (code, decision, reason, targets = []) => ({ code, decision, reason, rows, targets, missing, overridden: false });
    if (!rows.length)
        return res(EXIT.NO_MATCH, 'no-match', 'no matching process');
    const selfs = rows.filter(x => x.verdict === 'self');
    if (selfs.length && request.tool === 'kill')
        return res(EXIT.PROTECTED, 'refused', `${selfs.map(x => x.row.pid).join(', ')} is your own shell, harness or this guard`);
    if (selfs.length === rows.length)
        return res(EXIT.NO_MATCH, 'no-match', 'only your own shell or this guard matched');
    const prot = rows.filter(x => x.verdict === 'protected');
    if (prot.length)
        return res(EXIT.PROTECTED, 'refused', `matches the never-kill set: ${prot.map(x => `${x.row.pid} (${x.reason})`).join(', ')}`);
    const apps = rows.filter(x => x.verdict === 'foreign-app');
    if (apps.length && request.tool === 'kill')
        return res(EXIT.PROTECTED, 'refused', `not yours and not overridable: ${apps.map(x => `${x.row.pid} (${x.reason})`).join(', ')}`);
    const foreign = rows.filter(x => x.verdict === 'foreign');
    let targets = rows.filter(x => x.verdict === 'owned');
    let overridden = false;
    if (foreign.length && (request.tool === 'kill' || !targets.length)) {
        if (!override)
            return res(EXIT.SCOPE, 'refused', `not yours: ${foreign.map(x => x.row.pid).join(', ')}; give --override "<reason>" only if you are sure`);
        targets = targets.concat(foreign);
        overridden = true;
    }
    if (!targets.length)
        return res(EXIT.SCOPE, 'refused', 'every match belongs to someone else');
    if (request.pick) {
        targets.sort((a, b) => Date.parse(a.row.start) - Date.parse(b.row.start) || a.row.pid - b.row.pid);
        targets = [request.pick === 'n' ? targets.at(-1) : targets[0]];
    }
    if (targets.length > MAX_TARGETS)
        return res(EXIT.COUNT, 'refused', `${targets.length} targets, the limit is ${MAX_TARGETS}: narrow the pattern`);
    return { ...res(EXIT.OK, 'allow', overridden ? 'override' : 'owned', targets), overridden };
}
export function appendLog(logPath, entry) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    try {
        if (fs.statSync(logPath).size > LOG_ROTATE_BYTES)
            fs.renameSync(logPath, `${logPath}.1`);
    }
    catch { }
    const fd = fs.openSync(logPath, 'a', 0o600);
    try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, JSON.stringify(entry) + '\n');
    }
    finally {
        fs.closeSync(fd);
    }
}
const age = start => { const s = Math.max(0, Math.round((Date.now() - Date.parse(start)) / 1000)); return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
function processLabel(row) {
    const words = String(row.command || '').match(/[^\s"']+|"[^"]*"|'[^']*'/g) || [];
    const script = words[1]?.replace(/^['"]|['"]$/g, '');
    const name = script && /\.(?:[cm]?js|ts|py|sh|rb|pl)$/i.test(script) && !script.startsWith('-') ? base(script) : '';
    return diagnosticText([base(row.comm), name].filter(Boolean).join(' '), [], 64);
}
function render(result, opts, signalled, skipped) {
    const lines = [];
    const shown = [...result.targets, ...result.rows.filter(x => !result.targets.includes(x))].slice(0, 20);
    for (const x of shown) {
        const mark = result.targets.includes(x) ? (opts.dryRun ? 'would TERM' : 'TERM') : 'left alone';
        lines.push(`${String(x.row.pid).padStart(7)}  ${processLabel(x.row).padEnd(40)} ${age(x.row.start).padStart(5)}  ${mark.padEnd(10)}  ${x.reason}`);
    }
    if (result.rows.length > shown.length)
        lines.push(`        ... and ${result.rows.length - shown.length} more left alone`);
    for (const p of result.missing)
        lines.push(`${String(p).padStart(7)}  (no such process)`);
    if (result.code !== EXIT.OK)
        lines.push(`kill-guard: refused (exit ${result.code}): ${result.reason}`);
    else if (opts.dryRun)
        lines.push(`kill-guard: dry run, would send TERM to ${result.targets.length}`);
    else
        lines.push(`kill-guard: sent TERM to ${signalled.length}${skipped.length ? `, skipped ${skipped.length} (pid reused or gone)` : ''}`);
    return lines.join('\n');
}
export function run(argv, deps = {}) {
    const env = deps.env || process.env;
    const say = deps.print || (s => process.stdout.write(s + '\n'));
    const logPath = deps.logPath || path.join(env.HOME || os.homedir(), '.earmark', 'kill-guard.log');
    const g = parseGuardArgs(argv);
    if (g.help) {
        say(USAGE);
        return EXIT.OK;
    }
    const log = entry => { try {
        appendLog(logPath, { ts: new Date().toISOString(), session: env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || null, cwd: process.cwd(), ...entry });
    }
    catch { } };
    const out = (opts, payload, text) => say(opts?.json ? JSON.stringify(payload) : text);
    if (g.error) {
        out({}, g.error, `kill-guard: ${g.error.reason}`);
        return g.error.code;
    }
    const { opts, words } = g;
    const parsed = parseRequest(words);
    const what = parsed.request ? { tool: parsed.request.tool, pattern_supplied: Boolean(parsed.request.pattern), name_count: parsed.request.names?.length, pids: parsed.request.pids } : { tool: 'unsupported' };
    if (parsed.error) {
        log({ ...what, dry_run: opts.dryRun, decision: 'refused', exit: parsed.error.code, reason: parsed.error.reason, override: opts.override ? diagnosticText(opts.override) : null });
        out(opts, parsed.error, `kill-guard: refused (exit ${parsed.error.code}): ${parsed.error.reason}`);
        return parsed.error.code;
    }
    let result, ctx;
    try {
        const table = deps.table || readProcessTable({ exec: deps.exec });
        ctx = context(table, { selfPid: deps.selfPid ?? process.pid, uid: deps.uid ?? process.getuid(), env, home: env.HOME || os.homedir() });
        result = classify(parsed, table, ctx, opts.override);
    }
    catch (err) {
        const reason = 'could not read the process table, nothing signalled';
        log({ ...what, dry_run: opts.dryRun, decision: 'refused', exit: EXIT.INTERNAL, reason });
        out(opts, { code: EXIT.INTERNAL, reason }, `kill-guard: ${reason}`);
        return EXIT.INTERNAL;
    }
    const signalled = [], skipped = [];
    if (result.code === EXIT.OK && !opts.dryRun) {
        const reread = deps.readOne || (pid => readOne(pid, { exec: deps.exec }));
        const kill = deps.kill || ((pid, sig) => process.kill(pid, sig));
        for (const t of result.targets) {
            const now = reread(t.row.pid);
            if (!now || now.start !== t.row.start || now.command !== t.row.command) {
                skipped.push(t.row.pid);
                continue;
            }
            try {
                kill(t.row.pid, 'SIGTERM');
                signalled.push(t.row.pid);
            }
            catch {
                skipped.push(t.row.pid);
            }
        }
    }
    const targets = result.targets.map(t => ({ pid: t.row.pid, name: base(t.row.comm) }));
    if (result.code !== EXIT.OK && result.code !== EXIT.NO_MATCH || result.overridden || signalled.length) {
        log({ ...what, dry_run: opts.dryRun, decision: result.decision, exit: result.code, reason: result.reason,
            override: result.overridden ? diagnosticText(opts.override) : null, targets, signalled, skipped,
            matched_count: result.rows.length, matched: result.rows.slice(0, 20).map(x => ({ pid: x.row.pid, name: base(x.row.comm), verdict: x.verdict })) });
    }
    out(opts, { code: result.code, decision: result.decision, reason: result.reason, dry_run: opts.dryRun, targets, signalled, skipped,
        matched: result.rows.map(x => ({ pid: x.row.pid, name: base(x.row.comm), verdict: x.verdict, reason: x.reason })), missing: result.missing }, render(result, opts, signalled, skipped));
    return result.code;
}
const USAGE = `usage: kill-guard.mjs [--dry-run] [--json] [--override "<reason>"] <request>
  request: pkill [-f] [-x] [-i] [-n|-o] '<pattern>' | killall <name>... | kill [-TERM] <pid>...
Sends TERM to at most ${MAX_TARGETS} of your own processes (environment carries your
CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID, or a child of your harness). Never the hub,
tmux, harnesses, app bundles, host processes, your ancestors, or apps someone else started.`;
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = run(process.argv.slice(2));
}
