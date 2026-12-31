import path from "node:path";
export const FILE_TRANSFER_MAX_BYTES = 200 * 1024 * 1024;
export const SHA256 = /^[0-9a-f]{64}$/;
export function sourcePathSyntax(value: unknown): string {
    if (typeof value !== "string" || value.length < 3 || value.length > 1024 || /[\x00-\x1f\x7f]/.test(value))
        throw new Error("source_path must be an absolute or ~/ path to one file.");
    if (!value.startsWith("/") && !value.startsWith("~/"))
        throw new Error("source_path must start with / or ~/.");
    const segments = value.replace(/^~?\//, "").split("/");
    if (segments.some(s => s === "" || s === "." || s === ".."))
        throw new Error("source_path may not contain empty, . or .. segments.");
    return value;
}
export function homeRelative(value: string): string | null {
    if (value.startsWith("~/"))
        return value.slice(2);
    const m = /^\/(?:Users|home)\/[^/]+\/(.+)$/.exec(value);
    return m ? m[1] : null;
}
const DENIED_FOLDERS = [
    ".ssh", ".gnupg", ".earmark", "Library/Keychains", ".aws", ".azure", ".config/gcloud", ".config/gh", ".docker", ".kube",
    ".password-store",
    "Library/Application Support/Google/Chrome", "Library/Application Support/Google/Chrome Beta", "Library/Application Support/Google/Chrome Canary",
    "Library/Application Support/Chromium", "Library/Application Support/BraveSoftware", "Library/Application Support/Microsoft Edge",
    "Library/Application Support/Arc", "Library/Application Support/Firefox", "Library/Application Support/Vivaldi",
    "Library/Application Support/com.operasoftware.Opera", "Library/Safari", "Library/Containers/com.apple.Safari", "Library/Cookies",
    "Library/Application Support/Claude", "Library/Application Support/Codex",
    ".codex", ".local/share/opencode", ".config/opencode", ".openclaw",
    ".config/op", "Library/Application Support/1Password", "Library/Application Support/Telegram Desktop", "Library/Application Support/Slack",
    "Library/Containers/com.tinyspeck.slackmacgap", "Library/Application Support/discord", "Library/Application Support/Signal",
    ".config/rclone", ".terraform.d", ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".s3cfg",
    "Library/Messages", "Library/Mail", "Library/Group Containers/group.com.apple.notes",
    ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
].map(f => f.toLowerCase());
const DENIED_PATTERNS = [
    /^\.claude[^/]*(\/|$)/, /^\.config\/claude[^/]*(\/|$)/,
    /^library\/group containers\/[^/]*(1password|telegram|whatsapp)/,
    /^\.[a-z0-9_-]*history$/, /^\.lesshst$/, /^\.viminfo$/, /^\.zsh_sessions(\/|$)/, /^\.local\/share\/fish(\/|$)/,
    /^\.ipython\/[^/]+\/history\.sqlite/,
    /^\.npmrc$/, /^\.netrc$/, /^\.git-credentials$/, /^\.pypirc$/, /^\.pgpass$/,
];
const INBOX = /^\.earmark-private\/inbox\/\d+\/[^./][^/]*$/;
export function foldPath(value: string): string {
    return value.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}
export function deniedRelative(rel: string): boolean {
    const value = foldPath(rel);
    if (value.startsWith(".earmark-private/") || value === ".earmark-private")
        return !INBOX.test(value);
    // Keep hidden home entries private. The inbox exception above is narrower.
    if (value.startsWith("."))
        return true;
    return DENIED_FOLDERS.some(f => value === f || value.startsWith(f + "/")) || DENIED_PATTERNS.some(p => p.test(value));
}
export function safeDestName(value: unknown): string {
    if (typeof value !== "string")
        throw new Error("dest_name must be a file name.");
    const name = value.normalize("NFC").trim();
    if (!name || Array.from(name).length > 128 || name.startsWith(".") || name.includes("/") || name.includes("\\") || name !== path.posix.basename(name)
        || /[\x00-\x1f\x7f\u2028\u2029:]/.test(name) || /\.partial$/i.test(name))
        throw new Error("dest_name must be a plain file name: no slashes, no leading dot, at most 128 characters.");
    return name;
}
