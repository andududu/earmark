import { createRequire } from "node:module";
type Core = typeof import("@dicebear/core");
const require = createRequire(import.meta.url);
let core: Core | null = null;
let style: InstanceType<Core["Style"]> | null | undefined;
const cache = new Map<string, string | null>();
export const avatarsReady: Promise<boolean> = import("@dicebear/core").then(m => { core = m; return true; }, () => false);
export const avatarSeed = (name: string) => name.trim().normalize("NFKC").toLowerCase();
export function agentAvatarSvg(name: string): string | null {
    const seed = avatarSeed(name);
    if (!core)
        return null;
    if (cache.has(seed))
        return cache.get(seed)!;
    let svg: string | null = null;
    try {
        if (style === undefined)
            style = new core.Style(require("@dicebear/styles/bottts.json"));
        if (style)
            svg = new core.Avatar(style, { seed, size: 80 }).toString();
    }
    catch {
        style ??= null;
        svg = null;
    }
    if (cache.size >= 256)
        cache.delete(cache.keys().next().value!);
    cache.set(seed, svg);
    return svg;
}
