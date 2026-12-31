import { useLayoutEffect, useRef } from "react";
export default function useWorkspaceViewport<T extends HTMLElement>(active: boolean) {
    const ref = useRef<T>(null);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!active || !el)
            return;
        let frame = 0, poll = 0;
        const measure = () => {
            if (window.matchMedia("(max-width: 650px)").matches && el.closest(".agents-workspace")) {
                clearInterval(poll);
                poll = 0;
                el.style.removeProperty("height");
                return;
            }
            const viewport = window.visualViewport;
            const height = viewport?.height ?? window.innerHeight;
            const top = el.getBoundingClientRect().top + window.scrollY;
            const bottom = parseFloat(getComputedStyle(document.getElementById("root")!).paddingBottom) || 12;
            const touch = window.matchMedia("(pointer: coarse)").matches;
            el.style.height = `${Math.max(touch ? 0 : 220, height + (viewport?.offsetTop ?? 0) - top - bottom)}px`;
            el.toggleAttribute("data-keyboard", window.matchMedia("(max-width: 650px)").matches && (height < window.innerHeight * .8 || height < 600));
            const field = document.activeElement as HTMLElement | null;
            const typing = field?.isContentEditable || field?.tagName === "TEXTAREA" ||
                (field?.tagName === "INPUT" && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test((field as HTMLInputElement).type));
            const keyboard = touch && typing && window.innerHeight - height - (viewport?.offsetTop ?? 0) >= 120;
            if (keyboard && !poll)
                poll = window.setInterval(fit, 500);
            else if (!keyboard && poll) {
                clearInterval(poll);
                poll = 0;
            }
        };
        const fit = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
        let timers: number[] = [];
        const settle = () => { fit(); timers.forEach(clearTimeout); timers = [100, 300, 600, 1200].map(ms => window.setTimeout(fit, ms)); };
        measure();
        window.addEventListener("resize", fit);
        window.addEventListener("orientationchange", settle);
        document.addEventListener("focusin", settle);
        document.addEventListener("focusout", settle);
        window.visualViewport?.addEventListener("resize", fit);
        window.visualViewport?.addEventListener("scroll", fit);
        return () => {
            cancelAnimationFrame(frame);
            clearInterval(poll);
            timers.forEach(clearTimeout);
            window.removeEventListener("resize", fit);
            window.removeEventListener("orientationchange", settle);
            document.removeEventListener("focusout", settle);
            document.removeEventListener("focusin", settle);
            window.visualViewport?.removeEventListener("resize", fit);
            window.visualViewport?.removeEventListener("scroll", fit);
        };
    }, [active]);
    return ref;
}
