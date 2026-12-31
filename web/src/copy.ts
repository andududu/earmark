export async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    }
    catch {
    }
    let ta: HTMLTextAreaElement | undefined;
    try {
        ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        return document.execCommand("copy");
    }
    catch {
        return false;
    }
    finally {
        ta?.remove();
    }
}
