import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { DB_PATH } from "./config.js";
export function accountExistsOnDisk(filename = DB_PATH): boolean {
    if (!existsSync(filename))
        return false;
    const db = new Database(filename, { readonly: true, fileMustExist: true });
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'users'").get())
            return false;
        return !!db.prepare("SELECT id FROM users LIMIT 1").get();
    }
    finally {
        db.close();
    }
}
