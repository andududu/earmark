import net from "node:net";
import os from "node:os";
interface Svc {
    id: number;
    port: number | null;
    url: string | null;
}
function probe(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
    return new Promise((resolve) => {
        const s = net.connect({ host, port });
        const done = (ok: boolean) => {
            s.destroy();
            resolve(ok);
        };
        s.setTimeout(timeoutMs, () => done(false));
        s.once("connect", () => done(true));
        s.once("error", () => done(false));
    });
}
function target(s: Svc): {
    host: string;
    port: number;
} | null {
    if (s.url) {
        try {
            const u = new URL(s.url);
            return { host: u.hostname === "localhost" ? "127.0.0.1" : u.hostname, port: Number(u.port) || (u.protocol === "https:" ? 443 : 80) };
        }
        catch {
            return null;
        }
    }
    return s.port ? { host: "127.0.0.1", port: s.port } : null;
}
function localIps(): string[] {
    const out: string[] = [];
    for (const list of Object.values(os.networkInterfaces()))
        for (const i of list ?? [])
            if (i.family === "IPv4" && !i.internal)
                out.push(i.address);
    return out;
}
export async function runServicePass(hubUrl: string, token: string, externalAllowed: () => boolean = () => false): Promise<void> {
    let rows: Svc[] = [];
    try {
        const res = await fetch(`${hubUrl}/api/v1/ledger/services/mine`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok)
            return;
        rows = (await res.json()) as Svc[];
    }
    catch {
        return;
    }
    if (!rows.length)
        return;
    const results = await Promise.all(rows.map(async (s) => {
        const t = target(s);
        let up = false;
        if (t && (t.host === "127.0.0.1" || t.host === "::1" || externalAllowed())) {
            up = await probe(t.host, t.port);
            if (!up && t.host === "127.0.0.1")
                for (const ip of localIps())
                    if (await probe(ip, t.port)) {
                        up = true;
                        break;
                    }
        }
        return { id: s.id, up };
    }));
    try {
        await fetch(`${hubUrl}/api/v1/ledger/services/status`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ results }),
        });
    }
    catch {
    }
}
