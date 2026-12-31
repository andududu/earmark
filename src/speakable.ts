const SENTENCE = /[.!?:;]$/;
export function speakableText(input: string): string {
    let text = input.replace(/\r\n?/g, "\n");
    text = text.replace(/```[\s\S]*?(```|$)/g, "\n(code in the chat)\n");
    text = text.replace(/~~~[\s\S]*?(~~~|$)/g, "\n(code in the chat)\n");
    {
        const out: string[] = [];
        let inCode = false;
        for (const line of text.split("\n")) {
            const code = /^(?: {4,}|\t)\s*\S/.test(line) && !/^\s*(?:[-*+•]|\d{1,3}[.)])\s/.test(line);
            if (code) {
                if (!inCode)
                    out.push("(code in the chat)");
                inCode = true;
                continue;
            }
            if (inCode && !line.trim())
                continue;
            inCode = false;
            out.push(line);
        }
        text = out.join("\n");
    }
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim() ? alt : "an image");
    text = text.replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1");
    text = text.replace(/<(https?:\/\/[^>\s]+)>/g, "a link");
    text = text.replace(/\bhttps?:\/\/[^\s)]+?(?=[.,;:!?]*(?:\s|$|\)))/g, "a link");
    text = text.replace(/`([^`\n]*)`/g, (_m, code: string) => code.length <= 24 && !/[\/{}();=<>]/.test(code) ? code : "that");
    text = text.replace(/(^|\s)(?:~\/[\w.@-]+(?:\/[\w.@-]+)*|\/[\w.@-]+(?:\/[\w.@-]+)+?)(?=[.,;:!?]*(?:\s|$))/g, "$1a file");
    const lines: string[] = [];
    for (let line of text.split("\n")) {
        line = line.trim();
        if (!line || /^([-*_=|:\s])+$/.test(line)) {
            lines.push("");
            continue;
        }
        line = line.replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "").replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "")
            .replace(/^\[[ xX]\]\s+/, "");
        if (line.includes("|"))
            line = line.split("|").map(c => c.trim()).filter(Boolean).join(", ");
        line = line.replace(/(\*\*|__|~~)(.+?)\1/g, "$2").replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=$|[^\w*])/g, "$1$2");
        line = line.replace(/[*_~#]{2,}/g, "").replace(/\s{2,}/g, " ").trim();
        if (line)
            lines.push(line);
    }
    const out: string[] = [];
    for (const line of lines) {
        if (!line)
            continue;
        out.push(SENTENCE.test(line) || /[)"'”’]$/.test(line) ? line : `${line}.`);
    }
    const spoken = out.join(" ").replace(/\s+/g, " ").trim();
    return spoken || "I've put the details in the chat.";
}
