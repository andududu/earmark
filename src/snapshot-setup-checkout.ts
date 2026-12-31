import fs from "node:fs";
import path from "node:path";
export function checkSetupCheckout(directory: string, checkout: string): void {
    const marker = path.join(directory, "repo-path");
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw new Error("The checkout record is not a private regular file. Inspect repo-path before running setup; it was left unchanged.");
    const recorded = fs.readFileSync(marker, "utf8").trim();
    if (recorded !== checkout)
        throw new Error(`The recorded Earmark folder is ${recorded}. The current folder is ${checkout}. Run setup from the recorded folder, or restore that folder before retrying. If the recorded folder is permanently gone, rebuild it from a fresh clone at that recorded path, then run setup there. For a separate installation, use a separate HOME. The checkout record was left unchanged.`);
}
export function recordSetupCheckout(directory: string, checkout: string, port: number, run: string | undefined, command: string): boolean {
    if (command !== "start" || !run)
        return false;
    let state: {
        run?: string;
        port?: number;
    };
    try {
        const file = path.join(directory, "setup.json"), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink())
            return false;
        state = JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        return false;
    }
    if (state?.run !== run || state.port !== port)
        return false;
    try {
        fs.writeFileSync(path.join(directory, "repo-path"), checkout, { flag: "wx", mode: 0o600 });
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
            throw error;
        checkSetupCheckout(directory, checkout);
    }
    return true;
}
