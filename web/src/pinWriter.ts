export function pinWriter(options: {
    send: (pins: string[]) => Promise<string[]>;
    show: (pins: string[]) => void;
    fail: (error: unknown) => void;
}) {
    let confirmed: string[] = [], wanted: string[] | null = null, busy = false, version = 0;
    const flush = () => {
        if (busy || !wanted)
            return;
        const sending = wanted;
        wanted = null;
        busy = true;
        options.send(sending).then(pins => { confirmed = pins; if (!wanted)
            options.show(pins); }, error => { if (!wanted) {
            options.show(confirmed);
            options.fail(error);
        } }).finally(() => { busy = false; flush(); });
    };
    return {
        confirm(pins: string[]) { if (!busy && !wanted)
            confirmed = pins; },
        set(pins: string[]) { version++; wanted = pins; options.show(pins); flush(); },
        get pending() { return busy || wanted !== null; },
        get version() { return version; },
    };
}
export const readStillCurrent = (writer: {
    pending: boolean;
    version: number;
}, started: number) => !writer.pending && writer.version === started;
export function noteWriter(options: {
    send: (handle: string, note: string) => Promise<Record<string, string>>;
    show: (notes: Record<string, string>) => void;
    fail: (error: unknown) => void;
}) {
    let confirmed: Record<string, string> = {}, sending: [
        string,
        string
    ] | null = null, version = 0;
    const wanted = new Map<string, string>();
    const shown = () => {
        const notes = { ...confirmed };
        for (const [handle, note] of [...(sending ? [sending] : []), ...wanted]) {
            if (note)
                notes[handle] = note;
            else
                delete notes[handle];
        }
        return notes;
    };
    const flush = () => {
        if (sending)
            return;
        const next = wanted.entries().next();
        if (next.done)
            return;
        const [handle, note] = next.value;
        wanted.delete(handle);
        sending = [handle, note];
        options.send(handle, note).then(notes => { confirmed = notes; sending = null; options.show(shown()); }, error => { sending = null; options.show(shown()); options.fail(error); }).finally(flush);
    };
    return {
        confirm(notes: Record<string, string>) { if (!sending && !wanted.size)
            confirmed = notes; },
        set(handle: string, note: string) { version++; wanted.set(handle, note); options.show(shown()); flush(); },
        get pending() { return sending !== null || wanted.size > 0; },
        get version() { return version; },
    };
}
