import fs from "node:fs";
import { execFile } from "node:child_process";
import type { DB } from "./db.js";
import { recordMessage } from "./team-space.js";
export const GOG_SECTION = "Google accounts (gog)";
type State = "ok" | "fail" | "warn" | "info";
const GOG_PATHS = ["/opt/homebrew/bin/gog", "/usr/local/bin/gog"];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export function gogBin(exists: (p: string) => boolean = fs.existsSync): string | null {
    return GOG_PATHS.find(p => exists(p)) ?? null;
}
export function readGogAccounts(bin: string, timeoutMs = 60000): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(bin, ["auth", "list", "--check", "--json", "--timeout=10s"], { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => error && !stdout ? reject(new Error(error.message.replace(EMAIL, "<account>").slice(0, 160))) : resolve(stdout));
    });
}
export function gogAccountLines(raw: string): [
    State,
    string
][] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return [["warn", "gog's account list was not JSON; check by hand with: gog auth list --check"]];
    }
    const accounts = (parsed as {
        accounts?: unknown;
    })?.accounts;
    if (!Array.isArray(accounts))
        return [["warn", "gog's account list has no accounts array; check by hand with: gog auth list --check"]];
    if (!accounts.length)
        return [["info", "gog holds no Google accounts"]];
    const seen = new Map<string, number>();
    return accounts.map((a: any): [
        State,
        string
    ] => {
        const domain = typeof a?.email === "string" && a.email.includes("@") ? a.email.split("@").pop()!.toLowerCase() : "unknown domain";
        const n = (seen.get(domain) ?? 0) + 1;
        seen.set(domain, n);
        const label = n > 1 ? `${domain} #${n}` : domain;
        const services = Array.isArray(a?.services) && a.services.length ? a.services.filter((s: unknown) => typeof s === "string").join(", ") : "none recorded";
        const error = typeof a?.error === "string" ? a.error.replace(EMAIL, "<account>") : "";
        const line = (state: State, text: string): [
            State,
            string
        ] => [state, text.replace(EMAIL, "<account>")];
        if (a?.valid === true)
            return line("ok", `${label}: signed in; services: ${services}`);
        const expired = () => line("fail", `${label}: sign-in expired or revoked; services: ${services}. Owner re-authorizes it on this device (gog auth add <that account>)`);
        if (/invalid_grant/i.test(error))
            return expired();
        if (/keyring|keychain/i.test(error))
            return line("info", `${label}: token not readable from this process (keychain); not judged`);
        if (/expired|revoked/i.test(error))
            return expired();
        return line("warn", `${label}: could not be checked${error ? ` (${error.slice(0, 120)})` : ""}`);
    });
}
const labelOf = (text: string) => text.split(":")[0];
export function noteGogSignIns(db: DB, machine: string, result: unknown, now = Date.now()): number[] {
    const sections = (result as {
        doctor?: {
            sections?: {
                title?: unknown;
                lines?: {
                    state?: unknown;
                    text?: unknown;
                }[];
            }[];
        };
    } | null)?.doctor?.sections;
    const section = Array.isArray(sections) ? sections.find(s => s?.title === GOG_SECTION) : undefined;
    if (!section || !Array.isArray(section.lines))
        return [];
    db.exec("CREATE TABLE IF NOT EXISTS gog_signin_flags (machine TEXT NOT NULL, label TEXT NOT NULL, flagged_at TEXT NOT NULL, message_id INTEGER, PRIMARY KEY(machine,label))");
    const lines = section.lines.filter(l => typeof l?.text === "string" && typeof l?.state === "string") as {
        state: string;
        text: string;
    }[];
    for (const l of lines)
        if (l.state === "ok")
            db.prepare("DELETE FROM gog_signin_flags WHERE machine=? AND label=?").run(machine, labelOf(l.text));
    let profile: {
        handle: string | null;
    } | undefined;
    try {
        profile = db.prepare("SELECT handle FROM resident_profile LIMIT 1").get() as typeof profile;
    }
    catch {
        profile = undefined;
    }
    const sent: number[] = [];
    for (const l of lines.filter(l => l.state === "fail")) {
        const label = labelOf(l.text);
        if (db.prepare("SELECT 1 FROM gog_signin_flags WHERE machine=? AND label=?").get(machine, label))
            continue;
        if (!profile?.handle)
            continue;
        const body = `The Google account ${label} that gog uses on ${machine} has an expired or revoked sign-in, so gog reads with it fail until Owner re-authorizes it on that device. ` +
            `Noted once; it is noted again only after a check reads it signed in. ${l.text.slice(label.length + 2, 300)}`;
        const id = Number(db.prepare("INSERT INTO ledger_messages(from_handle,to_addr,kind,topic,body,priority) VALUES('earmark',?,'note','message',?,'normal')")
            .run(profile.handle, body.replace(EMAIL, "<account>").slice(0, 2000)).lastInsertRowid);
        recordMessage(db, id, []);
        db.prepare("INSERT INTO gog_signin_flags(machine,label,flagged_at,message_id) VALUES (?,?,?,?)").run(machine, label, new Date(now).toISOString(), id);
        sent.push(id);
    }
    return sent;
}
export async function gogDoctorLines(enabled: unknown = false, bin?: string | null, read: (bin: string) => Promise<string> = readGogAccounts): Promise<[
    State,
    string
][] | null> {
    if (enabled !== true)
        return null;
    if (bin === undefined)
        bin = gogBin();
    if (!bin)
        return null;
    try {
        return gogAccountLines(await read(bin));
    }
    catch (error) {
        return [["warn", `could not run gog's account check (${(error as Error).message}); check by hand with: gog auth list --check`]];
    }
}
