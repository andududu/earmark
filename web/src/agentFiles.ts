import type { AgentFileNotice } from "./api";
import type { ChatFile } from "./components/AgentChatMessage";
export const FILES_POINTER = /^Files for Owner: \d+ files?\. Read them in Earmark: /;
const PLAYABLE_VIDEO = new Set(["video/mp4", "video/quicktime"]);
const playable = (type: string) => PLAYABLE_VIDEO.has(type.toLowerCase());
type Mail = {
    id: number;
    from_handle: string;
    to_addr: string;
    body: string;
};
export const mentionsFiles = (mail: Mail[], handle: string) => mail.some(m => m.from_handle === handle && m.to_addr === "human" && FILES_POINTER.test(m.body));
export function withAgentFiles(m: Mail, handle: string, notices: AgentFileNotice[] | null | undefined): {
    text: string;
    files?: ChatFile[];
} {
    const notice = m.from_handle === handle && m.to_addr === "human" ? notices?.find(n => n.ledger_message_id === m.id && n.from === handle) : undefined;
    if (!notice)
        return { text: m.body };
    return { text: notice.body, files: notice.files.map(f => ({ name: f.name, type: f.type, url: f.url, image: f.image, ...(playable(f.type) ? { video: true } : {}) })) };
}
