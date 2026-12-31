export function normalizeRemote(value: string): string {
    if (/^(?:\/|\.{1,2}\/|~\/|[A-Za-z]:[\\/])/.test(value))
        return value;
    try {
        const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(value);
        const input = value.includes("://") ? value : scp ? `ssh://${scp[1]}/${scp[2]}` : `https://${value}`;
        const url = new URL(input);
        if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol))
            return "";
        return (url.host + url.pathname).replace(/\/$/, "").replace(/\.git$/, "");
    }
    catch {
        return "";
    }
}
