import { useEffect } from "react";
const typing = () => {
    const el = document.activeElement as HTMLElement | null;
    if (!el)
        return false;
    if (el.isContentEditable || el.tagName === "TEXTAREA")
        return true;
    return el.tagName === "INPUT" && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test((el as HTMLInputElement).type);
};
const standaloneScreenHeight = () => {
    const standalone = (navigator as Navigator & {
        standalone?: boolean;
    }).standalone === true || window.matchMedia("(display-mode: standalone)").matches;
    if (!standalone)
        return null;
    const { width, height } = window.screen;
    if (Math.abs(window.innerWidth - width) <= 1)
        return height;
    if (Math.abs(window.innerWidth - height) <= 1)
        return width;
    return null;
};
const safeTop = () => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;height:env(safe-area-inset-top)";
    document.body.appendChild(probe);
    const top = probe.getBoundingClientRect().height;
    probe.remove();
    return top;
};
export const bottomShortfall = (screen: number | null, innerHeight: number, top: number, portrait: boolean) => {
    if (!screen)
        return 0;
    if (portrait && top === 0)
        return 0;
    return Math.min(200, Math.max(0, screen - innerHeight));
};
export default function useMobileViewport(active: boolean) {
    useEffect(() => {
        if (!active)
            return;
        const root = document.documentElement;
        let frame = 0, timers: number[] = [], poll = 0;
        const update = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const viewport = window.visualViewport;
                root.style.setProperty("--workspace-height", `${viewport?.height ?? window.innerHeight}px`);
                root.style.setProperty("--workspace-top", `${viewport?.offsetTop ?? 0}px`);
                const covered = viewport ? window.innerHeight - viewport.height - viewport.offsetTop : 0;
                const keyboard = typing() && covered >= 120;
                const screen = standaloneScreenHeight();
                const short = bottomShortfall(screen, window.innerHeight, screen ? safeTop() : 0, screen === window.screen.height);
                root.style.setProperty("--keyboard-inset", `${keyboard ? Math.round(covered) : 0}px`);
                if (keyboard && !poll)
                    poll = window.setInterval(update, 500);
                else if (!keyboard && poll) {
                    clearInterval(poll);
                    poll = 0;
                }
                root.style.setProperty("--workspace-bottom-pad", keyboard ? "0px" : short ? `max(0px, calc(env(safe-area-inset-bottom) - ${Math.round(short)}px))` : "env(safe-area-inset-bottom)");
            });
        };
        update();
        const later = () => { update(); timers.forEach(clearTimeout); timers = [100, 300, 600, 1200].map(ms => window.setTimeout(update, ms)); };
        window.addEventListener("resize", later);
        window.addEventListener("orientationchange", later);
        document.addEventListener("focusin", later);
        document.addEventListener("focusout", later);
        window.visualViewport?.addEventListener("resize", update);
        window.visualViewport?.addEventListener("scroll", update);
        return () => {
            cancelAnimationFrame(frame);
            timers.forEach(clearTimeout);
            clearInterval(poll);
            window.removeEventListener("resize", later);
            window.removeEventListener("orientationchange", later);
            document.removeEventListener("focusin", later);
            document.removeEventListener("focusout", later);
            window.visualViewport?.removeEventListener("resize", update);
            window.visualViewport?.removeEventListener("scroll", update);
            root.style.removeProperty("--workspace-height");
            root.style.removeProperty("--workspace-top");
            root.style.removeProperty("--keyboard-inset");
            root.style.removeProperty("--workspace-bottom-pad");
        };
    }, [active]);
}
