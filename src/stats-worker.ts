import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { statsReport } from "./stats.js";
if (process.argv[1] === fileURLToPath(import.meta.url) && process.send)
    process.once("message", ({ file, params }) => {
        try {
            const db = new Database(file, { readonly: true, fileMustExist: true });
            try {
                const report = db.transaction(() => statsReport(db, params))();
                process.send!(report, (error: Error | null) => {
                    if (error)
                        process.exitCode = 1;
                    if (process.connected)
                        process.disconnect();
                });
            }
            finally {
                db.close();
            }
        }
        catch {
            process.exitCode = 1;
            if (process.connected)
                process.disconnect();
        }
    });
