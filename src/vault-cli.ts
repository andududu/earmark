import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { RouteSkip, gcpSecretNames, gcpSecretValue, onePasswordTitles, type Hit, type SecretRoutes } from "./secret-routes.js";
export type Fetch = typeof fetch;
export interface SecretClient {
    hubUrl: string;
    token: string;
    session: string;
    fetch?: Fetch;
}
interface Item {
    id: string;
    title: string;
    origins: string[];
    username: string | null;
    revision: number;
    fields: {
        password: boolean;
        totp: boolean;
    };
}
const ID = /^l[a-z2-7]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function sessionFrom(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
    const session = flag ?? env.CLAUDE_CODE_SESSION_ID ?? env.CODEX_THREAD_ID;
    if (!session || !UUID.test(session))
        throw new Error("Name your session: --session <uuid> (Claude Code and Codex set it for you as CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID).");
    return session;
}
async function call<T>(client: SecretClient, method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const doFetch = client.fetch ?? fetch;
    const res = await doFetch(client.hubUrl.replace(/\/$/, "") + path, { method,
        headers: { authorization: `Bearer ${client.token}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify({ session: client.session, ...body }) } : {}) });
    const parsed = await res.json().catch(() => null) as any;
    if (!res.ok)
        throw new Error(parsed?.error ?? `The hub answered ${res.status}.`);
    return parsed as T;
}
export async function listItems(client: SecretClient, query?: string, via = "api"): Promise<Item[]> {
    const q = new URLSearchParams({ session: client.session, via, ...(query ? { q: query } : {}) });
    return (await call<{
        items: Item[];
    }>(client, "GET", `/api/v1/vault/items?${q}`)).items;
}
export async function resolveItem(client: SecretClient, ref: string, via: string): Promise<Item> {
    if (ID.test(ref))
        return (await call<{
            item: Item;
        }>(client, "GET", `/api/v1/vault/items/${ref}?session=${client.session}`)).item;
    const hits = await listItems(client, ref, via);
    const want = ref.toLowerCase();
    const exact = hits.filter(i => i.title.toLowerCase() === want || i.origins.some(o => { try {
        return new URL(o).host === want;
    }
    catch {
        return false;
    } }));
    const pick = exact.length === 1 ? exact : hits;
    if (pick.length === 1)
        return pick[0];
    if (!pick.length)
        throw new Error(`No login matches "${ref}". Try \`earmark secret list\`.`);
    throw new Error(`"${ref}" matches ${pick.length} logins; use an id:\n` + pick.map(i => `  ${i.id}  ${i.title}${i.username ? `  (${i.username})` : ""}`).join("\n"));
}
export async function readField(client: SecretClient, item: Item, field: string, via: string): Promise<string> {
    return (await call<{
        value: string;
    }>(client, "POST", `/api/v1/vault/items/${item.id}/read`, { field, via })).value;
}
export async function totp(client: SecretClient, item: Item): Promise<{
    code: string;
    expires_in: number;
}> {
    return call(client, "POST", `/api/v1/vault/items/${item.id}/totp`, { via: "totp" });
}
const GEN = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#$%&*+-=?@_";
export function generatePassword(length = 24): string {
    if (!Number.isSafeInteger(length) || length < 12 || length > 128)
        throw new Error("--length must be between 12 and 128.");
    return Array.from({ length }, () => GEN[randomInt(GEN.length)]).join("");
}
export async function saveItem(client: SecretClient, input: {
    title?: string;
    origins: string[];
    username?: string;
    password?: string;
    update?: string;
}): Promise<Item> {
    const body = { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.origins.length || !input.update ? { origins: input.origins } : {}),
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.password !== undefined ? { password: input.password } : {}), via: "api" };
    if (!input.update)
        return (await call<{
            item: Item;
        }>(client, "POST", "/api/v1/vault/items", body)).item;
    const current = await resolveItem(client, input.update, "api");
    return (await call<{
        item: Item;
    }>(client, "PUT", `/api/v1/vault/items/${current.id}`, { ...body, expect_revision: current.revision })).item;
}
export class Masker {
    private readonly patterns: Buffer[];
    private readonly hold: number;
    private carry = Buffer.alloc(0);
    constructor(secret: string, private readonly label: string) {
        const forms = new Set([secret, Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url"), encodeURIComponent(secret)]);
        this.patterns = [...forms].filter(f => f.length >= 4 || f === secret).map(f => Buffer.from(f)).sort((a, b) => b.length - a.length);
        this.hold = Math.max(...this.patterns.map(p => p.length)) - 1;
    }
    private replace(buf: Buffer): Buffer {
        const out: Buffer[] = [];
        let at = 0;
        for (;;) {
            let best = -1, len = 0;
            for (const p of this.patterns) {
                const i = buf.indexOf(p, at);
                if (i >= 0 && (best < 0 || i < best)) {
                    best = i;
                    len = p.length;
                }
            }
            if (best < 0)
                break;
            out.push(buf.subarray(at, best), Buffer.from(this.label));
            at = best + len;
        }
        out.push(buf.subarray(at));
        return Buffer.concat(out);
    }
    push(chunk: Buffer): Buffer {
        const buf = this.replace(Buffer.concat([this.carry, chunk]));
        const cut = Math.max(0, buf.length - this.hold);
        this.carry = Buffer.from(buf.subarray(cut));
        return buf.subarray(0, cut);
    }
    idle(): Buffer {
        let keep = 0;
        for (let k = Math.min(this.carry.length, this.hold); k > 0 && !keep; k--) {
            const tail = this.carry.subarray(this.carry.length - k);
            if (this.patterns.some(p => p.subarray(0, k).equals(tail)))
                keep = k;
        }
        const out = this.carry.subarray(0, this.carry.length - keep);
        this.carry = Buffer.from(this.carry.subarray(this.carry.length - keep));
        return out;
    }
    flush(): Buffer { const out = this.replace(this.carry); this.carry = Buffer.alloc(0); return out; }
}
export function execWithSecret(argv: string[], secret: string, label: string, how: {
    env?: string;
    stdin?: boolean;
}, io: {
    stdout: NodeJS.WritableStream;
    stderr: NodeJS.WritableStream;
} = process): Promise<number> {
    if (!argv.length)
        return Promise.reject(new Error("Give the command after --, for example: earmark secret exec github --env GH_PASSWORD -- ./login.sh"));
    if (how.env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(how.env))
        return Promise.reject(new Error("--env must be a variable name."));
    if (!how.env && !how.stdin)
        return Promise.reject(new Error("Say how the command gets the secret: --env NAME or --stdin."));
    return new Promise((resolve, reject) => {
        const child = spawn(argv[0], argv.slice(1), {
            env: how.env ? { ...process.env, [how.env]: secret } : process.env,
            stdio: [how.stdin ? "pipe" : "inherit", "pipe", "pipe"],
        });
        const streams = [[child.stdout!, io.stdout], [child.stderr!, io.stderr]] as const;
        let open: number = streams.length, exitCode: number | null = null;
        const done = () => { if (open === 0 && exitCode !== null)
            resolve(exitCode); };
        for (const [from, to] of streams) {
            const mask = new Masker(secret, `[vault:${label}]`);
            let timer: NodeJS.Timeout | null = null;
            const write = (b: Buffer) => { if (b.length)
                to.write(b); };
            from.on("data", (chunk: Buffer) => {
                write(mask.push(chunk));
                if (timer)
                    clearTimeout(timer);
                timer = setTimeout(() => write(mask.idle()), 150);
            });
            from.on("end", () => { if (timer)
                clearTimeout(timer); write(mask.flush()); open--; done(); });
        }
        child.on("error", reject);
        child.on("close", (code, signal) => { exitCode = code ?? (signal ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9 } as Record<string, number>)[signal] ?? 1) : 1); done(); });
        if (how.stdin) {
            child.stdin!.on("error", () => { });
            child.stdin!.end(secret);
        }
    });
}
export async function secretCommand(args: string[], client: Omit<SecretClient, "session">, out = { stdout: process.stdout, stderr: process.stderr }, readStdin: () => Promise<string> = defaultStdin, routes?: SecretRoutes): Promise<number> {
    const dash = args.indexOf("--");
    const own = dash >= 0 ? args.slice(0, dash) : args, argv = dash >= 0 ? args.slice(dash + 1) : [];
    const flags = new Map<string, string | true>(), multi = new Map<string, string[]>(), positional: string[] = [];
    const valued = new Set(["session", "field", "env", "title", "origin", "username", "length", "update", "gcp"]);
    for (let i = 0; i < own.length; i++) {
        const a = own[i];
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        const name = a.slice(2);
        if (valued.has(name)) {
            const v = own[++i];
            if (v === undefined)
                throw new Error(`--${name} needs a value.`);
            flags.set(name, v);
            multi.set(name, [...(multi.get(name) ?? []), v]);
        }
        else
            flags.set(name, true);
    }
    const [sub, ref] = positional;
    const str = (k: string) => typeof flags.get(k) === "string" ? flags.get(k) as string : undefined;
    let named: SecretClient | undefined;
    const c = () => named ??= { ...client, session: sessionFrom(str("session")) };
    const note = (s: string) => out.stderr.write(s + "\n");
    const line = (s: string) => out.stdout.write(s + "\n");
    switch (sub) {
        case "list": {
            const vault = (i: Item) => line(`${i.id}  ${i.title}${i.username ? `  ${i.username}` : ""}${i.origins.length ? `  ${i.origins.join(" ")}` : ""}${i.fields.totp ? "  [totp]" : ""}`);
            if (!routes) {
                for (const i of await listItems(c(), ref))
                    vault(i);
                return 0;
            }
            let failed = false;
            try {
                const items = await listItems(c(), ref);
                items.forEach(vault);
                note(`earmark secret list: vault ${items.length} match${items.length === 1 ? "" : "es"}`);
            }
            catch (error) {
                failed = true;
                note(`earmark secret list: vault: ${(error as Error).message}`);
            }
            const show = (h: Hit) => line(`${h.source}  ${h.title}  (${h.where})`);
            const other = async (source: string, find: () => Promise<Hit[]>) => {
                try {
                    const hits = await find();
                    hits.forEach(show);
                    note(`earmark secret list: ${source} ${hits.length} match${hits.length === 1 ? "" : "es"}`);
                }
                catch (error) {
                    note(`earmark secret list: ${source} skipped: ${error instanceof RouteSkip ? error.message : "lookup failed"}`);
                }
            };
            await other("1password", async () => {
                if (!routes.op)
                    throw new RouteSkip("op is not installed on this device");
                if (!routes.onePasswordItem?.trim())
                    throw new RouteSkip("no service-account item set (config secrets.onePasswordItem)");
                let token: string;
                try {
                    token = await readField(c(), await resolveItem(c(), routes.onePasswordItem, "exec"), "password", "exec");
                }
                catch (error) {
                    throw new RouteSkip(`no service-account token from the vault (${(error as Error).message.split("\n")[0]})`);
                }
                return onePasswordTitles(routes, token, ref);
            });
            await other("gcp", () => gcpSecretNames(routes, ref));
            return failed ? 1 : 0;
        }
        case "get": {
            if (!ref)
                throw new Error("usage: earmark secret get <item> [--field password]");
            const item = await resolveItem(c(), ref, "get");
            line(await readField(c(), item, str("field") ?? "password", "get"));
            return 0;
        }
        case "totp": {
            if (!ref)
                throw new Error("usage: earmark secret totp <item>");
            const t = await totp(c(), await resolveItem(c(), ref, "totp"));
            line(`${t.code}  (${t.expires_in}s left)`);
            return 0;
        }
        case "exec": {
            const gcp = str("gcp");
            if (gcp !== undefined) {
                if (ref)
                    throw new Error("Name either a vault item or --gcp <secret>, not both.");
                if (!routes)
                    throw new Error("Secret Manager is not available here.");
                if (!str("env") && flags.get("stdin") !== true)
                    throw new Error("Say how the command gets the secret: --env NAME or --stdin.");
                if (!argv.length)
                    throw new Error("Give the command after --, for example: earmark secret exec --gcp stripe-key --env STRIPE_KEY -- ./report.sh");
                let value: string;
                try {
                    value = await gcpSecretValue(routes, gcp);
                }
                catch (error) {
                    throw new Error(`Secret Manager: ${error instanceof RouteSkip ? error.message : "read failed"}`);
                }
                note(`earmark secret exec: gcp ${gcp} read, passed by ${str("env") ? "env " + str("env") : "stdin"}`);
                return execWithSecret(argv, value, `gcp-${gcp}`.slice(0, 40), { env: str("env"), stdin: flags.get("stdin") === true }, out);
            }
            if (!ref)
                throw new Error("usage: earmark secret exec <item> [--field password] (--env NAME | --stdin) -- <command> [args…]");
            const item = await resolveItem(c(), ref, "exec");
            const value = await readField(c(), item, str("field") ?? "password", "exec");
            return execWithSecret(argv, value, item.title.replace(/[^\w.-]+/g, "-").slice(0, 40) || item.id, { env: str("env"), stdin: flags.get("stdin") === true }, out);
        }
        case "save": {
            const update = str("update");
            const title = str("title");
            if (!update && !title)
                throw new Error("usage: earmark secret save --title <t> --origin <site> [--username <u>] [--generate [--length 24] | --password-stdin]\n       earmark secret save --update <item> [--generate | --password-stdin]");
            let password: string | undefined;
            if (flags.get("generate") === true)
                password = generatePassword(str("length") ? Number(str("length")) : 24);
            else if (flags.get("password-stdin") === true)
                password = (await readStdin()).replace(/\r?\n$/, "");
            const item = await saveItem(c(), { title, origins: multi.get("origin") ?? [], username: str("username"), password, update });
            line(`saved ${item.id}  ${item.title}  revision ${item.revision}${password !== undefined ? "  (password stored, not shown)" : ""}`);
            return 0;
        }
        default:
            throw new Error(`usage:
  earmark secret list [query]                                                 also 1Password titles and Secret Manager names
  earmark secret get <item> [--field password|username|totp|notes|field-N]     prints the value
  earmark secret totp <item>                                                  prints the current code
  earmark secret exec <item> [--field f] (--env NAME | --stdin) -- <cmd> [args…]
  earmark secret exec --gcp <secret> (--env NAME | --stdin) -- <cmd> [args…]   a Secret Manager secret, latest version
  earmark secret save --title <t> --origin <site> [--username <u>] [--generate [--length N] | --password-stdin]
  earmark secret save --update <item> [--generate | --password-stdin]
every access is recorded with your session; see "Using the vault" in the guide`);
    }
}
async function defaultStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin)
        chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
}
