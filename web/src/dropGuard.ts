const carriesFiles = (event: DragEvent) => !!event.dataTransfer && Array.from(event.dataTransfer.types).includes("Files");
export function guardFileDrops(win: Window = window): void {
    win.addEventListener("dragover", event => {
        if (!carriesFiles(event) || event.defaultPrevented)
            return;
        event.preventDefault();
        event.dataTransfer!.dropEffect = "none";
    });
    win.addEventListener("drop", event => { if (carriesFiles(event))
        event.preventDefault(); });
}
