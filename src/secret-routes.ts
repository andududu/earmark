import { execFile } from "node:child_process";
const RUN_TIMEOUT_MS = 30000;
const GCP_NAME = /^[A-Za-z0-9_-]{1,255}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
const GCP_ACCOUNT = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;
export interface GcpTarget {
    project: string;
    account?: string | null;
}
export interface SecretRoutes {
    op: string | null;
    gcloud: string | null;
    gcp: GcpTarget | null;
    onePasswordItem?: string;
}
export interface Hit {
    source: "1password" | "gcp";
    title: string;
    where: string;
}
export class RouteSkip extends Error {
}
function run(bin: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{
    stdout: Buffer;
    stderr: string;
}> {
    return new Promise((resolve, reject) => {
        execFile(bin, args, { env: env ?? process.env, timeout: RUN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
            const err = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
            if (error) {
                const first = err.split("\n").map(l => l.trim()).find(Boolean) ?? (error as Error).message;
                reject(new RouteSkip(first.slice(0, 200)));
            }
            else
                resolve({ stdout: stdout as Buffer, stderr: err });
        });
    });
}
const scrub = (text: string, secret: string) => secret ? text.split(secret).join("[hidden]") : text;
const matches = (title: string, query?: string) => !query || title.toLowerCase().includes(query.toLowerCase());
export async function onePasswordTitles(routes: SecretRoutes, token: string, query?: string): Promise<Hit[]> {
    if (!routes.op)
        throw new RouteSkip("op is not installed on this device");
    let out: Buffer;
    try {
        ({ stdout: out } = await run(routes.op, ["item", "list", "--format", "json"], { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token }));
    }
    catch (error) {
        throw new RouteSkip(scrub((error as Error).message, token));
    }
    let items: unknown;
    try {
        items = JSON.parse(out.toString("utf8"));
    }
    catch {
        throw new RouteSkip("op returned something other than JSON");
    }
    if (!Array.isArray(items))
        throw new RouteSkip("op returned something other than a list");
    return items.flatMap((i: any) => typeof i?.title === "string" && matches(i.title, query)
        ? [{ source: "1password" as const, title: i.title, where: `vault ${typeof i?.vault?.name === "string" ? i.vault.name : "?"}` }] : []);
}
function gcpArgs(routes: SecretRoutes): string[] {
    if (!routes.gcloud)
        throw new RouteSkip("gcloud is not installed on this device");
    const g = routes.gcp;
    if (!g)
        throw new RouteSkip("no Secret Manager project set for this device (config secrets.gcp.project)");
    if (!GCP_PROJECT.test(g.project))
        throw new RouteSkip("config secrets.gcp.project is not a project id");
    if (g.account && !GCP_ACCOUNT.test(g.account))
        throw new RouteSkip("config secrets.gcp.account is not an account");
    return ["--project", g.project, ...(g.account ? ["--account", g.account] : []), "--quiet"];
}
export async function gcpSecretNames(routes: SecretRoutes, query?: string): Promise<Hit[]> {
    const scope = gcpArgs(routes);
    const { stdout } = await run(routes.gcloud!, ["secrets", "list", "--format=json(name)", ...scope]);
    let rows: unknown;
    try {
        rows = JSON.parse(stdout.toString("utf8") || "[]");
    }
    catch {
        throw new RouteSkip("gcloud returned something other than JSON");
    }
    if (!Array.isArray(rows))
        throw new RouteSkip("gcloud returned something other than a list");
    return rows.flatMap((r: any) => {
        const name = typeof r?.name === "string" ? r.name.split("/").pop()! : "";
        return name && matches(name, query) ? [{ source: "gcp" as const, title: name, where: `project ${routes.gcp!.project}` }] : [];
    });
}
export async function gcpSecretValue(routes: SecretRoutes, name: string): Promise<string> {
    if (!GCP_NAME.test(name))
        throw new RouteSkip("a Secret Manager name is letters, digits, - and _ only");
    const scope = gcpArgs(routes);
    const { stdout } = await run(routes.gcloud!, ["secrets", "versions", "access", "latest", "--secret", name, ...scope]);
    return stdout.toString("utf8").replace(/\r?\n$/, "");
}
