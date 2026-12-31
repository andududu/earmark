import { useMemo, useState } from "react";
import { Avatar, Style } from "@dicebear/core";
import definition from "@dicebear/styles/bottts.json";
const style = new Style(definition);
const avatars = new Map<string, string | null>();
export const isAvatarTile = (_src: string | null | undefined) => false;
export function agentAvatarUri(name: string) {
    const seed = name.trim().normalize("NFKC").toLowerCase();
    if (avatars.has(seed))
        return avatars.get(seed)!;
    let src: string | null;
    try {
        src = new Avatar(style, { seed, size: 80 }).toDataUri();
    }
    catch {
        src = null;
    }
    if (avatars.size >= 512)
        avatars.delete(avatars.keys().next().value!);
    avatars.set(seed, src);
    return src;
}
export default function AgentAvatar({ name, picture }: {
    name: string;
    picture?: string | null;
}) {
    const seed = name.trim().normalize("NFKC").toLowerCase();
    const [failed, setFailed] = useState<string | null>(null), [pictureFailed, setPictureFailed] = useState<string | null>(null);
    const generated = useMemo(() => agentAvatarUri(seed), [seed]);
    const own = !!picture && pictureFailed !== picture;
    const src = own ? picture : generated;
    return <span className={`chat-avatar ${own ? "avatar-picture" : isAvatarTile(src) ? "avatar-tile" : ""}`} aria-hidden="true">
    {src && (own || failed !== src)
            ? <img key={src} src={src} alt="" width={80} height={80} onError={() => own ? setPictureFailed(picture) : setFailed(src)}/>
            : name.slice(0, 2).toUpperCase()}
  </span>;
}
