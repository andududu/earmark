import { outboundFetch, type OutboundConfig } from "./outbound.js";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { Hono } from "hono";
import type { DB } from "./db.js";
import { mountResidentNotifications } from "./resident-notifications.js";
import { ResidentBridge } from "./resident-bridge.js";
import { ResidentStore } from "./resident-store.js";
import { TelegramClient } from "./resident-telegram.js";
import { CONFIG_PATH, DB_PATH, EARMARK_DIR } from "./config.js";
const SENDER = "resident-health-guard";
export async function independentGuardNotification(db: DB, machine: string, token: string, payload: unknown, transport?: Pick<ConstructorParameters<typeof ResidentBridge>[1], "clientFactory" | "processIdentity" | "now">, config: OutboundConfig = {}) {
    const p = new ResidentStore(db).getProfile();
    const sender = db.prepare("SELECT machine,external,session_uuid,purpose FROM ledger_agents WHERE handle=?").get(SENDER) as {
        machine: string;
        external: number;
        session_uuid: string | null;
        purpose: string;
    } | undefined;
    if (p.machine !== machine || !sender || sender.machine !== machine || sender.external !== 0 || sender.session_uuid || sender.purpose !== "Independent Earmark daemon and delivery guard v1")
        throw Error("notification_sender_unavailable");
    const app = new Hono();
    app.onError(cause => new Response(JSON.stringify({ error: "notification_unavailable" }), { status: 503 }));
    mountResidentNotifications(app, db, c => {
        const auth = c.req.header("authorization") ?? "";
        const row = auth.startsWith("Bearer ") ? db.prepare("SELECT name FROM machines WHERE token_hash=?")
            .get(createHash("sha256").update(auth.slice(7)).digest("hex")) as {
            name: string;
        } | undefined : undefined;
        return { ok: row?.name === machine, machine: row?.name ?? null };
    }, { machine });
    const input = payload as Record<string, unknown>;
    if (!input || Object.keys(input).some(k => !["request_id", "body", "delivery_channel"].includes(k)))
        throw Error("notification_input");
    const request = async (suffix: string, body?: unknown) => {
        const r = await app.request("http://guard.local/api/v1/ledger/resident/notify" + suffix, { method: body ? "POST" : "GET",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
        if (!r.ok)
            throw Error("notification_route_unavailable");
        return await r.json() as any;
    };
    const notice = await request("", { ...input, from: SENDER, ...(input.delivery_channel === "earmark" ? {} : { urgent: true }) });
    if (typeof notice.delivery_id === "number" && ["pending", "sending"].includes(notice.status)) {
        const bridge = new ResidentBridge(db, { machine, storagePath: path.join(EARMARK_DIR, "resident"), notificationOnly: notice.delivery_id,
            clientFactory: token => new TelegramClient({ token, fetchImpl: (url, init) => outboundFetch("telegram", config)(url, { ...init,
                    signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(3000)]) }) }), ...transport });
        try {
            await bridge.sendOnce();
        }
        catch { }
    }
    const result = await request("/" + notice.id);
    return Object.fromEntries(["ok", "id", "ledger_message_id", "delivery_id", "status", "delivery_channel", "delivery_confirmed", "reply_available", "reused"]
        .filter(k => result[k] !== undefined).map(k => [k, result[k]]));
}
async function main() {
    const configStat = fs.lstatSync(CONFIG_PATH), dbStat = fs.lstatSync(DB_PATH);
    if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.uid !== process.getuid?.() ||
        !dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.uid !== process.getuid?.())
        throw Error("installation_unavailable");
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    if (config.role !== "hub" || typeof config.hub?.token !== "string")
        throw Error("not_local_hub");
    let input = "";
    for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 16384)
            throw Error("notification_input");
    }
    const db = new Database(DB_PATH, { fileMustExist: true, timeout: 2000 });
    try {
        db.pragma("foreign_keys=ON");
        const machine = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(createHash("sha256").update(config.hub.token).digest("hex")) as {
            name: string;
        } | undefined;
        if (!machine)
            throw Error("notification_auth_unavailable");
        console.log(JSON.stringify(await independentGuardNotification(db, machine.name, config.hub.token, JSON.parse(input), undefined, config)));
    }
    finally {
        db.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
    void main().catch(() => {
        console.log(JSON.stringify({ ok: false, status: "unavailable", delivery_confirmed: false }));
        process.exitCode = 1;
    });
