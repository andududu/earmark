import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
const SD_LISTEN_FDS_START = 3;
export function takeSystemdSockets(env: NodeJS.ProcessEnv = process.env, pid = process.pid): Map<string, number> {
    const fds = new Map<string, number>();
    const listenPid = Number(env.LISTEN_PID), count = Number(env.LISTEN_FDS);
    const names = (env.LISTEN_FDNAMES ?? "").split(":");
    delete env.LISTEN_PID;
    delete env.LISTEN_FDS;
    delete env.LISTEN_FDNAMES;
    if (listenPid !== pid || !Number.isInteger(count) || count < 1 || count > 16)
        return fds;
    for (let i = 0; i < count; i++) {
        const name = names[i] || `fd${i}`;
        if (!fds.has(name))
            fds.set(name, SD_LISTEN_FDS_START + i);
    }
    return fds;
}
export function listenHub(server: Server, options: {
    name: string;
    host: string;
    port: number;
    fds: Map<string, number>;
}, onListening?: () => void): "systemd" | "bound" {
    const fd = options.fds.get(options.name);
    if (fd !== undefined) {
        server.listen({ fd }, onListening);
        return "systemd";
    }
    server.listen(options.port, options.host, onListening);
    return "bound";
}
function isStream(req: IncomingMessage) {
    return String(req.headers.accept ?? "").includes("text/event-stream");
}
type Conn = {
    socket: Socket;
    active: number;
};
type Tracked = {
    server: Server;
    active: Set<{
        req: IncomingMessage;
        res: ServerResponse;
    }>;
    upgraded: Set<Socket>;
    conns: Map<Socket, Conn>;
    draining: boolean;
};
export function trackServer(server: Server): Tracked {
    const tracked: Tracked = { server, active: new Set(), upgraded: new Set(), conns: new Map(), draining: false };
    server.on("connection", (socket: Socket) => {
        tracked.conns.set(socket, { socket, active: 0 });
        socket.on("close", () => tracked.conns.delete(socket));
    });
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
        const entry = { req, res }, conn = tracked.conns.get(req.socket);
        tracked.active.add(entry);
        if (conn)
            conn.active++;
        if (tracked.draining)
            res.shouldKeepAlive = false;
        res.on("close", () => { tracked.active.delete(entry); if (conn)
            conn.active--; });
    });
    server.on("upgrade", (req: IncomingMessage, socket: Socket) => {
        tracked.upgraded.add(socket);
        tracked.conns.delete(req.socket);
        socket.on("close", () => tracked.upgraded.delete(socket));
    });
    return tracked;
}
export type DrainReport = {
    ms: number;
    finished: number;
    ended_streams: number;
    ended_upgrades: number;
    cut: number;
};
const drainController = new AbortController();
export const hubDraining: AbortSignal = drainController.signal;
export function untilDrain(signal?: AbortSignal | null): AbortSignal {
    return signal ? AbortSignal.any([signal, hubDraining]) : hubDraining;
}
export async function drainHub(servers: Tracked[], options: {
    timeoutMs: number;
    idleGraceMs?: number;
    now?: () => number;
}): Promise<DrainReport> {
    const now = options.now ?? Date.now, started = now(), grace = options.idleGraceMs ?? 1500;
    let endedStreams = 0, endedUpgrades = 0;
    for (const t of servers) {
        t.draining = true;
        for (const { res } of t.active)
            if (!res.headersSent)
                res.shouldKeepAlive = false;
        NetServer.prototype.close.call(t.server);
        for (const entry of t.active)
            if (isStream(entry.req)) {
                entry.res.destroy();
                endedStreams++;
            }
        for (const socket of t.upgraded) {
            socket.destroy();
            endedUpgrades++;
        }
    }
    if (!drainController.signal.aborted)
        drainController.abort();
    const sweep = () => {
        if (now() - started < grace)
            return;
        for (const t of servers)
            for (const conn of t.conns.values())
                if (conn.active === 0)
                    conn.socket.destroy();
    };
    const initial = servers.reduce((n, t) => n + t.active.size, 0);
    sweep();
    const open = () => servers.reduce((n, t) => n + t.conns.size + t.upgraded.size, 0);
    while (open() > 0 && now() - started < options.timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 10));
        sweep();
    }
    const cut = servers.reduce((n, t) => n + t.active.size, 0);
    for (const t of servers) {
        for (const conn of t.conns.values())
            conn.socket.destroy();
        for (const socket of t.upgraded)
            socket.destroy();
    }
    return { ms: now() - started, finished: Math.max(0, initial - cut), ended_streams: endedStreams, ended_upgrades: endedUpgrades, cut };
}
export function trackIntervals(target: typeof globalThis = globalThis) {
    const handles = new Set<ReturnType<typeof setInterval>>();
    const originalSet = target.setInterval, originalClear = target.clearInterval;
    target.setInterval = ((...args: Parameters<typeof setInterval>) => {
        const handle = originalSet(...args);
        handles.add(handle);
        return handle;
    }) as typeof setInterval;
    target.clearInterval = ((handle?: ReturnType<typeof setInterval> | string | number) => {
        handles.delete(handle as ReturnType<typeof setInterval>);
        originalClear(handle as ReturnType<typeof setInterval>);
    }) as typeof clearInterval;
    return {
        get size() { return handles.size; },
        stopAll() { for (const handle of handles)
            originalClear(handle); const n = handles.size; handles.clear(); return n; },
    };
}
export const HUB_SOCKET = "hub", GUEST_SOCKET = "guest";
function listenAddress(host: string, port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error(`invalid port ${port}`);
    if (!/^[0-9a-fA-F.:]+$/.test(host))
        throw new Error(`invalid listen host ${host}`);
    return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}
export function socketUnits(options: {
    host: string;
    port: number;
    guestPort?: number | null;
}) {
    const unit = (description: string, address: string, name: string) => `[Unit]
Description=${description}
# Written by \`earmark hub-sockets install\`; see docs/zero-downtime-deploys.md.

[Socket]
ListenStream=${address}
FileDescriptorName=${name}
Service=earmark.service
NoDelay=true
Backlog=4096

[Install]
WantedBy=sockets.target
`;
    const files: Record<string, string> = {
        "earmark.socket": unit("earmark hub listener (held across restarts)", listenAddress(options.host, options.port), HUB_SOCKET),
    };
    const sockets = ["earmark.socket"];
    if (options.guestPort) {
        files["earmark-guest.socket"] = unit("earmark public guest listener (held across restarts)", listenAddress("127.0.0.1", options.guestPort), GUEST_SOCKET);
        sockets.push("earmark-guest.socket");
    }
    files["earmark.service.d/sockets.conf"] = `# Written by \`earmark hub-sockets install\`; see docs/zero-downtime-deploys.md.
[Unit]
Requires=${sockets.join(" ")}
After=${sockets.join(" ")}

[Service]
Sockets=${sockets.join(" ")}
# SIGTERM drains (bounded 8 s in the hub); leave room before SIGKILL.
TimeoutStopSec=20
`;
    return { files, sockets };
}
export type SystemctlRunner = (args: string[]) => {
    ok: boolean;
    stdout: string;
};
export function installHubSockets(options: {
    unitDir: string;
    host: string;
    port: number;
    guestPort?: number | null;
    switchOver: boolean;
    hasAccount: boolean;
    systemctl: SystemctlRunner;
    fs?: Pick<typeof import("node:fs"), "mkdirSync" | "readFileSync" | "writeFileSync" | "existsSync" | "rmSync">;
    join?: (...parts: string[]) => string;
}) {
    if (!options.hasAccount)
        return { status: "setup_required" as const, changed: [], removed: [], sockets: [] };
    const fsys = options.fs!, join = options.join!, sc = options.systemctl;
    const { files, sockets } = socketUnits(options);
    const guestUnit = "earmark-guest.socket";
    const read = (name: string) => { const dest = join(options.unitDir, name); return fsys.existsSync(dest) ? fsys.readFileSync(dest, "utf8") : null; };
    const names = [...new Set([...Object.keys(files), guestUnit])];
    const previous = new Map(names.map(name => [name, read(name)] as const));
    const desired = (name: string) => files[name] ?? null;
    const changed = names.filter(name => previous.get(name) !== desired(name));
    const removed = changed.filter(name => desired(name) === null);
    const written = changed.filter(name => desired(name) !== null);
    const isActive = (unit: string) => sc(["--user", "is-active", "--quiet", unit]).ok;
    const inactive = sockets.filter(s => !isActive(s));
    const restartSockets = sockets.filter(s => written.includes(s) && !inactive.includes(s));
    const staleGuestActive = removed.includes(guestUnit) && isActive(guestUnit);
    if (!changed.length && !inactive.length)
        return { status: "ready" as const, changed, removed, sockets };
    if (!options.switchOver)
        return { status: "pending_switch" as const, changed: [], removed: [], sockets };
    const apply = (contents: (name: string) => string | null) => {
        for (const name of names) {
            const dest = join(options.unitDir, name), text = contents(name);
            if (text === null) {
                if (fsys.existsSync(dest))
                    fsys.rmSync(dest);
                continue;
            }
            fsys.mkdirSync(join(dest, ".."), { recursive: true });
            fsys.writeFileSync(dest, text);
        }
    };
    const must = (args: string[]) => { if (!sc(args).ok)
        throw new Error(`systemctl ${args.slice(1).join(" ")} failed`); };
    if (!sc(["--user", "stop", "earmark.service"]).ok)
        return { status: "failed" as const, recovered: isActive("earmark.service"), error: "systemctl stop earmark.service failed", changed: [], removed: [], sockets };
    try {
        if (staleGuestActive)
            must(["--user", "stop", guestUnit]);
        if (restartSockets.length)
            must(["--user", "stop", ...restartSockets]);
        if (removed.includes(guestUnit))
            sc(["--user", "disable", guestUnit]);
        apply(desired);
        must(["--user", "daemon-reload"]);
        must(["--user", "enable", ...sockets]);
        must(["--user", "start", ...sockets]);
        return { status: "switched" as const, changed, removed, sockets };
    }
    catch (error) {
        return { status: "failed" as const, recovered: recover(), error: (error as Error).message, changed, removed, sockets };
    }
    function recover() {
        const attempt = (step: () => unknown) => { try {
            step();
        }
        catch { } };
        attempt(() => sc(["--user", "stop", ...sockets]));
        attempt(() => sc(["--user", "disable", ...sockets.filter(s => previous.get(s) === null)]));
        for (const name of names)
            attempt(() => {
                const dest = join(options.unitDir, name), text = previous.get(name) ?? null;
                if (text === null) {
                    if (fsys.existsSync(dest))
                        fsys.rmSync(dest);
                    return;
                }
                fsys.mkdirSync(join(dest, ".."), { recursive: true });
                fsys.writeFileSync(dest, text);
            });
        attempt(() => sc(["--user", "daemon-reload"]));
        const hadSockets = sockets.filter(s => previous.get(s) !== null);
        if (hadSockets.length)
            attempt(() => sc(["--user", "start", ...hadSockets]));
        attempt(() => sc(["--user", "start", "earmark.service"]));
        try {
            return isActive("earmark.service");
        }
        catch {
            return false;
        }
    }
}
