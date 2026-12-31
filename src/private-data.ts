import fs from "node:fs";
import path from "node:path";
const FILES = new Set([
    "config.json", "earmark.db", "earmark.db-wal", "earmark.db-shm", "earmark.log",
    "dictate.log", "dictate-build.log", "node-path", "repo-path", "ledger-hook.curlrc",
    "dictate-build.exit", "dev.earmark.dictate-build.plist",
    "heartbeat-wakes.json", "wake-request-outbox.json", "provider-limit-holds.json",
    "claude-usage.json", "disk-usage.json",
]);
const DIRECTORIES = new Set([
    "backups", "credentials", "keys", "spool", "launch-journal", "kill-journal",
    "device-task-journal", "autonomy", "call-recordings", "meetings", "resident",
    "recovered-drafts", "draft-recovery", "resident-captures", "resident-strands", "ask-index",
]);
type Anchor = {
    path: string;
    stat: fs.Stats;
};
type Entry = Anchor & {
    directory: boolean;
    parents: Anchor[];
};
export function createPrivateFile(file: string): void {
    try {
        fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600));
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
            throw error;
    }
}
function* dataEntries(root: string, failed: (file: string, error: unknown) => void): Generator<Entry> {
    const owner = process.getuid?.();
    const inspect = (file: string, listed = false): fs.Stats | undefined => {
        try {
            const stat = fs.lstatSync(file, { throwIfNoEntry: false });
            if (!stat && listed)
                failed(file, { code: "ENOENT" });
            return stat;
        }
        catch (error) {
            failed(file, error);
            return undefined;
        }
    };
    const names = (directory: string, parents: Anchor[]): string[] => {
        try {
            if (parents.some(parent => {
                const stat = fs.lstatSync(parent.path);
                return !stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== parent.stat.dev || stat.ino !== parent.stat.ino;
            })) {
                failed(directory, { code: "ESTALE" });
                return [];
            }
            return fs.readdirSync(directory);
        }
        catch (error) {
            failed(directory, error);
            return [];
        }
    };
    const stat = inspect(root);
    if (!stat)
        return;
    yield { path: root, stat, directory: true, parents: [] };
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner)
        return;
    function* walk(directory: string, parents: Anchor[]): Generator<Entry> {
        for (const name of names(directory, parents)) {
            const file = path.join(directory, name), child = inspect(file, true);
            if (!child)
                continue;
            yield { path: file, stat: child, directory: child.isDirectory(), parents };
            if (child.isDirectory() && !child.isSymbolicLink() && child.uid === owner)
                yield* walk(file, [...parents, { path: file, stat: child }]);
        }
    }
    for (const name of names(root, [{ path: root, stat }])) {
        if (!FILES.has(name) && !DIRECTORIES.has(name))
            continue;
        const file = path.join(root, name), child = inspect(file, true);
        if (!child)
            continue;
        const parents = [{ path: root, stat }];
        yield { path: file, stat: child, directory: DIRECTORIES.has(name), parents };
        if (DIRECTORIES.has(name) && child.isDirectory() && !child.isSymbolicLink() && child.uid === owner)
            yield* walk(file, [...parents, { path: file, stat: child }]);
    }
}
export function tightenPrivateData(root: string, log = console.error): number {
    let changed = 0, skipped = 0;
    for (const entry of dataEntries(root, () => skipped++)) {
        const { stat, path: file } = entry;
        if (stat.uid !== process.getuid?.() || stat.isSymbolicLink() || stat.isDirectory() !== entry.directory ||
            !(stat.isDirectory() || stat.isFile()) || stat.isFile() && stat.nlink !== 1 || !(stat.mode & 0o077))
            continue;
        try {
            const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
                const opened = fs.fstatSync(fd);
                if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.uid !== stat.uid ||
                    opened.isFile() && opened.nlink !== 1) {
                    skipped++;
                    continue;
                }
                if (entry.parents.some(parent => {
                    const current = fs.lstatSync(parent.path, { throwIfNoEntry: false });
                    return !current?.isDirectory() || current.isSymbolicLink() || current.dev !== parent.stat.dev || current.ino !== parent.stat.ino;
                })) {
                    skipped++;
                    continue;
                }
                fs.fchmodSync(fd, opened.mode & 0o700);
                changed++;
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            skipped++;
        }
    }
    if (changed || skipped)
        log(`earmark: private data permissions: tightened ${changed}, skipped ${skipped}${skipped ? " (inspect permissions in the Earmark data folder)" : ""}`);
    return changed;
}
export function privateDataProblems(root: string): {
    path: string;
    problem: string;
}[] {
    const problems: {
        path: string;
        problem: string;
    }[] = [];
    for (const { path: file, stat, directory } of dataEntries(root, (file, error) => {
        problems.push({ path: file, problem: `cannot inspect (${(error as NodeJS.ErrnoException)?.code ?? "unreadable"})` });
    })) {
        const problem = stat.isSymbolicLink() ? "is a symbolic link; inspect its target separately" :
            (directory ? !stat.isDirectory() : !stat.isFile()) ? "has an unexpected file type" :
                stat.uid !== process.getuid?.() ? "is owned by another account" :
                    stat.mode & 0o077 ? `mode ${(stat.mode & 0o777).toString(8)} allows other accounts access` : null;
        if (problem)
            problems.push({ path: file, problem });
    }
    return problems;
}
