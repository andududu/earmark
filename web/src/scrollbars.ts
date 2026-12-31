export function hasClassicScrollbars(doc: Document = document): boolean {
    const probe = doc.createElement("div");
    probe.className = "scrollbar-probe";
    probe.style.cssText = "position:absolute;top:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden";
    doc.body.appendChild(probe);
    const width = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    return width > 0;
}
export function watchScrollbarStyle(win: Window = window): void {
    const check = () => win.document.documentElement.classList.toggle("classic-scrollbars", hasClassicScrollbars(win.document));
    check();
    win.addEventListener("focus", check);
}
