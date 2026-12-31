import type { Server } from "node:http";
export function retryingTailnetListener(options: {
    boundHost: string;
    discoverIp: () => string | null | Promise<string | null>;
    bind: (ip: string) => Server;
    onError: (ip: string | null, error: unknown) => void;
}): () => Promise<void> {
    let server: Server | null = null, checking = false;
    return async () => {
        if (server || checking)
            return;
        checking = true;
        let ip: string | null = null;
        try {
            ip = await options.discoverIp();
            if (!ip || ip === options.boundHost)
                return;
            const candidate = options.bind(ip);
            server = candidate;
            candidate.on("error", error => {
                if (server !== candidate)
                    return;
                server = null;
                try {
                    candidate.close();
                }
                catch { }
                options.onError(ip, error);
            });
            candidate.once("close", () => { if (server === candidate)
                server = null; });
        }
        catch (error) {
            options.onError(ip, error);
        }
        finally {
            checking = false;
        }
    };
}
