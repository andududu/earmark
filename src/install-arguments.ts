export function installationArgumentError(command: string, args: readonly string[]): string | null {
    if (command === "install-daemon" && args.length !== 0)
        return "usage: earmark install-daemon";
    if (command === "hub-sockets" &&
        !(args[0] === "install" && (args.length === 1 ||
            (args.length === 2 && args[1] === "--no-switch"))))
        return "usage: earmark hub-sockets install [--no-switch]";
    return null;
}
