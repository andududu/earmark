import { enrolledHub } from "../scripts/enrolled-hub.mjs";
export const HUB_TRANSPORT_REFUSAL = "Hub connection blocked: use HTTPS for another computer, or HTTP on a loopback address for this computer only. No credential was sent.";
export function secureHubOrigin(value: string): string {
    try {
        return enrolledHub({ role: "agent", hub: { url: value } });
    }
    catch {
        throw new Error(HUB_TRANSPORT_REFUSAL);
    }
}
export type HubConnectionLine = {
    state: "ok" | "fail" | "warn" | "info";
    text: string;
};
export async function hubConnectionLines(cfg: {
    role: string;
    machineName: string;
    hub: {
        url: string;
        port: number;
        token: string | null;
    };
}, request: typeof fetch = fetch): Promise<HubConnectionLine[]> {
    const lines: HubConnectionLine[] = [];
    let url: string;
    try {
        url = secureHubOrigin(cfg.role === "hub" ? `http://127.0.0.1:${cfg.hub.port}` : cfg.hub.url);
    }
    catch {
        return [{ state: "fail", text: HUB_TRANSPORT_REFUSAL + " Set hub.url to the hub's HTTPS origin before restarting this client." }];
    }
    try {
        const r = await request(`${url}/`, { redirect: "error", signal: AbortSignal.timeout(4000) });
        lines.push({ state: r.ok ? "ok" : "fail", text: `${url} → HTTP ${r.status}${r.ok ? "" : " — on the hub: check the daemon log (journalctl --user -u earmark on Linux, ~/.earmark/earmark.log on macOS); on a device: check hub.url in the config and that the hub is up"}` });
    }
    catch {
        lines.push({ state: "fail", text: `${url} unreachable — check the hub, the HTTPS front end and the configured hub.url.` });
    }
    if (cfg.hub.token) {
        try {
            const r = await request(`${url}/api/v1/ledger/agents`, { redirect: "error", headers: { authorization: `Bearer ${cfg.hub.token}` }, signal: AbortSignal.timeout(4000) });
            lines.push(r.ok ? { state: "ok", text: "machine token accepted by the hub" }
                : r.status === 401 ? { state: "fail", text: `machine token REJECTED — replace on the hub: earmark token new ${cfg.machineName} --replace --hub https://<hub-host> (the previous token will stop working)` }
                    : { state: "warn", text: `token check got HTTP ${r.status} — the hub answered but looks unhealthy; see the hub connection check above` });
        }
        catch {
            lines.push({ state: "warn", text: "token check skipped (hub unreachable)" });
        }
    }
    else if (cfg.role === "hub")
        lines.push({ state: "info", text: "no local machine token yet — earmark ledger install mints one" });
    return lines;
}
export function hookHubMismatch(cfg: {
    role: string;
    hub: {
        url: string;
        port: number;
    };
}, body: string): HubConnectionLine | null {
    for (const literal of body.match(/https?:\/\/[^\s'"<>`\\]+/gi) ?? []) {
        try {
            const destination = new URL(literal);
            if (destination.username || destination.password)
                throw new Error();
            secureHubOrigin(destination.origin);
        }
        catch {
            return { state: "fail", text: "Installed inbox hook has an unsafe or unverifiable destination and may still send the machine token there. Updating Earmark does not replace this script. Set hub.url to HTTPS (or local loopback HTTP), then run earmark ledger install before using the hook. The installed hook has not been changed." };
        }
    }
    let url: string;
    try {
        url = secureHubOrigin(cfg.role === "hub" ? `http://127.0.0.1:${cfg.hub.port}` : cfg.hub.url);
    }
    catch {
        return null;
    }
    return body.includes(url) ? null : { state: "warn", text: `hook targets a different hub URL than config (${url}) — re-run earmark ledger install` };
}
