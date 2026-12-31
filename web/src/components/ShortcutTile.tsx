import { useState } from "react";
import Icon from "./Icon";
import { shortcutPreviewUrl, shortcutTile, type ShortcutPreview } from "../shortcutTile";
export default function ShortcutTileView({ id, url, title, preview }: {
    id: number;
    url: string;
    title: string;
    preview?: ShortcutPreview | null;
}) {
    const tile = shortcutTile(url, title);
    const src = shortcutPreviewUrl(id, preview);
    const [failed, setFailed] = useState<string | null>(null);
    if (src && failed !== src)
        return <span className="chat-shortcut-tile preview" aria-hidden="true">
    <img key={src} src={src} alt="" width={38} height={38} loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} onError={() => setFailed(src)} onLoad={e => { if (!e.currentTarget.naturalWidth)
            setFailed(src); }}/>
  </span>;
    if (tile.kind === "route" && tile.icon)
        return <span className="chat-shortcut-tile route" aria-hidden="true"><Icon name={tile.icon} size={18}/></span>;
    return <span className="chat-shortcut-tile monogram" data-tone={tile.tone} aria-hidden="true">{tile.letter}</span>;
}
