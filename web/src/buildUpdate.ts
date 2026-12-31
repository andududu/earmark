const BOOT_MS = 3000;
const CHECK_EVERY_MS = 60000;
const VISIBLE_POLL_MS = 10 * 60000;
export const BUILD_ID = typeof document === "undefined" ? null : document.querySelector<HTMLMetaElement>("meta[name=earmark-build]")?.content ?? null;
export const buildIdOf = (html: string) => /<meta name="earmark-build" content="([^"]+)"/.exec(html)?.[1] ?? null;
export function watchForNewBuild() {
    if (!BUILD_ID)
        return;
    let pending = false, touched = false, checkedAt = 0;
    const worker = "serviceWorker" in navigator && window.isSecureContext ? navigator.serviceWorker : null;
    const busy = () => [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>("textarea, input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=submit]):not([type=button]):not([type=range]):not([type=file])")]
        .some(el => el.value.trim() !== "")
        || !!document.querySelector(".agent-chat-attachments li, .agent-chat-message.sending, .modal");
    const reload = () => { if (!busy())
        window.location.reload(); };
    const newer = (id: string | null) => {
        if (!id || id === BUILD_ID)
            return;
        if (!touched && performance.now() < BOOT_MS)
            reload();
        else
            pending = true;
    };
    for (const type of ["pointerdown", "keydown"])
        window.addEventListener(type, () => { touched = true; }, { once: true, capture: true });
    const check = async () => {
        if (pending || Date.now() - checkedAt < CHECK_EVERY_MS)
            return;
        checkedAt = Date.now();
        worker?.getRegistration().then(r => r?.update()).catch(() => { });
        if (worker?.controller) {
            worker.controller.postMessage({ type: "earmark:check-shell" });
            return;
        }
        try {
            const res = await fetch("/", { cache: "no-store", credentials: "same-origin" });
            if (res.ok)
                newer(buildIdOf(await res.text()));
        }
        catch { }
    };
    worker?.addEventListener("message", event => { if (event.data?.type === "earmark:shell-updated")
        newer(event.data.entry ?? null); });
    worker?.controller?.postMessage({ type: "earmark:hello" });
    const front = () => {
        if (document.visibilityState !== "visible")
            return;
        if (pending) {
            reload();
            return;
        }
        void check();
    };
    document.addEventListener("visibilitychange", front);
    window.addEventListener("focus", front);
    window.addEventListener("online", front);
    setInterval(() => { if (document.visibilityState === "visible")
        void check(); }, VISIBLE_POLL_MS);
}
