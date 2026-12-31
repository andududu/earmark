import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { insideNativeFolder, transcriptFile } from "./agent-chat.js";
export const LOGIN_WINDOW_MS = 60 * 60000;
const TAIL_BYTES = 128 * 1024;
export const LOGIN_REFUSAL = "Claude sign-in refused this session";
export async function recentClaudeLoginChange(home:string,now:number,grace:number):Promise<number|null>{
 const dir=path.resolve(process.env.CLAUDE_CONFIG_DIR??path.join(home,'.claude'));
 const profile=dir===path.join(home,'.claude')?path.join(home,'.claude.json'):path.join(dir,'.claude.json');
 const stamps=await Promise.all([profile,path.join(dir,'.credentials.json')].map(async file=>{try{return (await stat(file)).mtimeMs;}catch{return 0;}}));
 const at=Math.max(...stamps);return at>0&&at<=now&&now-at<=LOGIN_WINDOW_MS+grace?at:null;
}
export async function claudeLoginRefused(home: string, uuid: string, screen: string, at: number, now: number): Promise<boolean> {
    const tail = screen.split("\n").slice(-16).join("\n");
    if (now - at <= LOGIN_WINDOW_MS && /^\s*(?:⎿\s*)?(?:API Error:\s*)?This session belongs to another account,\s+so nothing was sent\.\s+Send a message to choose which account to use\.\s*$/m.test(tail))
        return true;
    try {
        const file = await transcriptFile("claude-code", uuid, home);
        if (path.basename(file) !== uuid + ".jsonl" || !await insideNativeFolder("claude-code", file, home))
            return false;
        const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const info = await f.stat();
            if (!info.isFile())
                return false;
            const length = Math.min(info.size, TAIL_BYTES), buffer = Buffer.alloc(length);
            const { bytesRead } = await f.read(buffer, 0, length, info.size - length);
            const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
            if (length < info.size)
                lines.shift();
            for (const line of lines) {
                if (!line.includes("stored_login_refused"))
                    continue;
                try {
                    const r = JSON.parse(line);
                    if (r?.type !== "assistant" || r.sessionId !== uuid || r.isSidechain || typeof r.timestamp !== "string")
                        continue;
                    const t = Date.parse(r.timestamp);
                    if (!(t >= at && t <= Math.min(now, at + LOGIN_WINDOW_MS)))
                        continue;
                    if (r.isApiErrorMessage === true && r.apiError === "stored_login_refused")
                        return true;
                }
                catch { }
            }
        }
        finally {
            await f.close();
        }
    }
    catch { }
    return false;
}
