import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { CONFIG_PATH } from "./config.js";
import { openDb } from "./db.js";
import { sha256 } from "./server.js";
import type { EarmarkConfig } from "./types.js";
export function enrollLocalMachine(cfg: EarmarkConfig): void {
    if (cfg.role !== "hub")
        throw new Error("Local enrollment requires a hub on this computer.");
    const db = openDb();
    try {
        db.transaction(() => {
            const row = db.prepare("SELECT token_hash FROM machines WHERE name=?").get(cfg.machineName) as {
                token_hash: string | null;
            } | undefined;
            if (row?.token_hash && (!cfg.hub.token || row.token_hash !== sha256(cfg.hub.token)))
                throw new Error("This machine already has a different credential; its enrollment was left unchanged. Restore its private config.json backup (including hub.token), then rerun earmark ledger install.");
            if (!cfg.hub.token) {
                cfg.hub.token = randomBytes(24).toString("hex");
                const tmp = CONFIG_PATH + ".enroll";
                fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
                fs.renameSync(tmp, CONFIG_PATH);
            }
            db.prepare("INSERT INTO machines (name, token_hash) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash WHERE machines.token_hash IS NULL")
                .run(cfg.machineName, sha256(cfg.hub.token));
        }).immediate();
    }
    finally {
        db.close();
    }
}
