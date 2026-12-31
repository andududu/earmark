import Icon from "./Icon";
export type DeviceKind = "macos" | "linux" | "unknown";
export function deviceKind(platform: string | undefined): DeviceKind {
    const os = (platform ?? "").trim().split(/\s+/)[0].toLowerCase();
    if (os === "darwin" || os === "macos")
        return "macos";
    if (os === "linux")
        return "linux";
    return "unknown";
}
const APPLE = "M15.5 3.8c.8-1 1.4-2.4 1.2-3.8-1.2.1-2.7.8-3.5 1.8-.8.9-1.5 2.3-1.3 3.7 1.3.1 2.7-.7 3.6-1.7zM12.2 6.9c-1 0-2.4-1.1-4-1-2 0-3.9 1.2-5 3-2.1 3.7-.5 9.1 1.5 12.1 1 1.5 2.2 3.1 3.8 3 1.5-.1 2.1-1 3.9-1 1.8 0 2.4 1 4 1 1.6-.1 2.7-1.5 3.7-3 1.2-1.7 1.6-3.3 1.7-3.4-.1 0-3.2-1.2-3.2-4.9 0-3 2.5-4.5 2.6-4.6-1.4-2.1-3.6-2.3-4.4-2.4-2-.2-3.7 1.1-4.6 1.1z";
const TUX = "M12 1.5c2.6 0 4.2 2.1 4.2 4.9 0 1.6.6 2.9 1.6 4.4 1.2 1.8 1.8 3.8 1.6 6-.2 2.8-2.2 4.7-4.9 4.7h-5c-2.7 0-4.7-1.9-4.9-4.7-.2-2.2.4-4.2 1.6-6 1-1.5 1.6-2.8 1.6-4.4 0-2.8 1.6-4.9 4.2-4.9z"
    + "M7.8 15.6a4.2 5 0 1 0 8.4 0a4.2 5 0 1 0-8.4 0z"
    + "M9.1 5.6a1.2 1.3 0 1 0 2.4 0a1.2 1.3 0 1 0-2.4 0zM12.5 5.6a1.2 1.3 0 1 0 2.4 0a1.2 1.3 0 1 0-2.4 0z"
    + "M10.1 5.8a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0zM12.9 5.8a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0z"
    + "M10.4 8c.9-.5 2.3-.5 3.2 0-.5.9-1 1.3-1.6 1.3S10.9 8.9 10.4 8z";
const TUX_FEET = "M5.6 21.4c0-1 1.3-1.7 2.9-1.7s2.6.8 2.6 1.7-1.2 1.6-2.8 1.6-2.7-.6-2.7-1.6zM12.9 21.4c0-.9 1-1.7 2.6-1.7s2.9.7 2.9 1.7-1.1 1.6-2.7 1.6-2.8-.7-2.8-1.6z";
export default function DeviceGlyph({ platform, size = 20 }: {
    platform: string | undefined;
    size?: number;
}) {
    const kind = deviceKind(platform);
    if (kind === "unknown")
        return <Icon name="laptop" size={size}/>;
    return <svg className="ic device-glyph" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden data-kind={kind}>
    {kind === "macos" ? <path d={APPLE}/> : <><path fillRule="evenodd" d={TUX}/><path d={TUX_FEET}/></>}
  </svg>;
}
