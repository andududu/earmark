import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, type KnowledgePage } from "../api";
import { editableInPlace } from "../markdownPreserve";
import { afterSave, SAVE_IDLE_MS, saveRequest, splitTitle, type LiveRecord } from "../wikiLiveSave";
import { AutoformatCancelled, autoformatText } from "../wikiNotes";
import KnowledgeMarkdown, { linkTarget, pageTarget } from "./KnowledgeMarkdown";
import { SkeletonList } from "./Skeleton";
const WikiEditor = lazy(() => import("./WikiEditor"));
export type LiveStatus = "idle" | "unsaved" | "saving" | "saved" | "error";
const STATUS: Record<LiveStatus, string> = { idle: "", unsaved: "Unsaved changes", saving: "Saving…", saved: "Saved", error: "Not saved" };
export type LiveFormat = {
    busy: boolean;
    storing: boolean;
    error: string;
    note: string;
    canUndo: boolean;
};
export const LIVE_FORMAT_IDLE: LiveFormat = { busy: false, storing: false, error: "", note: "", canUndo: false };
export type LiveFormatControls = {
    run: () => void;
    undo: () => void;
    cancel: () => void;
    flush: () => Promise<boolean>;
};
export default function WikiLivePage({ page, paths, onStored, onMarkdown, onStatus, onFormat, bindFormat }: {
    page: KnowledgePage;
    paths: string[];
    onStored: (page: KnowledgePage) => void;
    onMarkdown: (body: string, base: string, conflict: boolean) => void;
    onStatus: (status: LiveStatus, text: string, error?: string) => void;
    onFormat?: (state: LiveFormat) => void;
    bindFormat?: (controls: LiveFormatControls | null) => void;
}) {
    const [reload, setReload] = useState(0);
    const [source, setSource] = useState(page.body);
    const [unsupported, setUnsupported] = useState(false);
    const record = useRef<LiveRecord | null>(null);
    const current = useRef<string | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const saving = useRef<Promise<void> | null>(null);
    const typedSince = useRef(false);
    const dirty = useRef(false);
    const read = useRef<(() => string) | null>(null);
    const pendingReload = useRef<{
        body: string;
        version: string;
    } | null>(null);
    const status = useCallback((next: LiveStatus, error?: string) => onStatus(next, STATUS[next], error), [onStatus]);
    const stored = useRef({ body: page.body, version: page.version });
    const [locked, setLocked] = useState(false);
    const formatState = useRef<LiveFormat>(LIVE_FORMAT_IDLE);
    const undoBody = useRef<string | null>(null);
    const formatSeq = useRef(0), formatAbort = useRef<AbortController | null>(null);
    const publish = useCallback((next: LiveFormat) => { formatState.current = next; onFormat?.(next); }, [onFormat]);
    useEffect(() => {
        record.current = null;
        current.current = null;
        setSource(page.body);
        setUnsupported(false);
        setReload((n) => n + 1);
        status("idle");
        stored.current = { body: page.body, version: page.version };
        undoBody.current = null;
    }, [page.path]);
    const save = useCallback(async (): Promise<void> => {
        if (timer.current) {
            clearTimeout(timer.current);
            timer.current = null;
        }
        if (saving.current) {
            await saving.current;
        }
        if (read.current && record.current) {
            const now = read.current();
            if (now !== current.current) {
                current.current = now;
                typedSince.current = true;
                dirty.current = true;
            }
        }
        const held = record.current, text = current.current;
        if (!held || text === null)
            return;
        let request;
        try {
            request = saveRequest(held, text);
        }
        catch (error) {
            console.warn(`earmark wiki: ${held.path}: ${(error as Error).message}; opening the Markdown editor with the text as typed`);
            status("error", "Couldn't save in place. Your text is in the Markdown editor; save it there.");
            onMarkdown(held.head + text, held.version, false);
            return;
        }
        if (!request) {
            dirty.current = false;
            status("saved");
            return;
        }
        typedSince.current = false;
        status("saving");
        console.info(`earmark wiki: autosave ${request.path}: ${request.body.length} characters on ${request.base_version.slice(0, 8)}`);
        saving.current = (async () => {
            try {
                const result = await api.saveKnowledge(request);
                const outcome = afterSave(held, request, text, result);
                stored.current = { body: result.body, version: result.version };
                if (outcome.kind === "stored") {
                    record.current = outcome.record;
                    console.info(`earmark wiki: saved ${result.path} as ${result.version.slice(0, 8)}`);
                }
                else {
                    console.info(`earmark wiki: saved ${result.path} merged with another edit as ${result.version.slice(0, 8)}; reloading when idle`);
                    pendingReload.current = { body: outcome.reload, version: outcome.version };
                }
                onStored(result);
                if (!typedSince.current)
                    dirty.current = false;
                status(typedSince.current ? "unsaved" : "saved");
                if (pendingReload.current && !typedSince.current) {
                    const next = pendingReload.current;
                    pendingReload.current = null;
                    record.current = null;
                    current.current = null;
                    setSource(next.body);
                    setReload((n) => n + 1);
                }
            }
            catch (error) {
                const code = (error as {
                    status?: number;
                }).status;
                console.warn(`earmark wiki: autosave ${request.path} failed${code ? ` (${code})` : ""}`);
                if (code === 409) {
                    status("error", "Changed elsewhere on the same lines. Merge it in the Markdown editor.");
                    onMarkdown(request.body, request.base_version, true);
                    return;
                }
                status("error", (error as Error).message);
            }
            finally {
                saving.current = null;
            }
        })();
        await saving.current;
    }, [onMarkdown, onStored, status]);
    useEffect(() => {
        const hidden = () => { if (document.visibilityState === "hidden")
            void save(); };
        const leaving = (event: BeforeUnloadEvent) => { if (dirty.current || timer.current || saving.current) {
            void save();
            event.preventDefault();
            event.returnValue = "";
        } };
        document.addEventListener("visibilitychange", hidden);
        window.addEventListener("beforeunload", leaving);
        return () => { document.removeEventListener("visibilitychange", hidden); window.removeEventListener("beforeunload", leaving); void save(); };
    }, [save]);
    const ready = useCallback((baseline: string) => {
        const { head, rest } = splitTitle(source);
        if (!editableInPlace(rest, baseline)) {
            console.info(`earmark wiki: ${page.path} has blocks the live editor cannot keep; showing it read-only with Markdown editing`);
            setUnsupported(true);
            return;
        }
        record.current = { path: page.path, head, original: rest, version: page.version, baseline };
        current.current = baseline;
    }, [source, page.path, page.version]);
    const change = useCallback((markdown: string) => {
        if (formatState.current.canUndo || formatState.current.note || formatState.current.error) {
            undoBody.current = null;
            publish(LIVE_FORMAT_IDLE);
        }
        current.current = markdown;
        typedSince.current = true;
        dirty.current = true;
        status("unsaved");
        if (timer.current)
            clearTimeout(timer.current);
        timer.current = setTimeout(() => { timer.current = null; void save(); }, SAVE_IDLE_MS);
    }, [save, status, publish]);
    const replaceStored = useCallback(async (body: string, summary: string) => {
        const result = await api.saveKnowledge({ path: page.path, body, base_version: stored.current.version, summary });
        console.info(`earmark wiki: ${summary.toLowerCase()} ${result.path} stored as ${result.version.slice(0, 8)}`);
        stored.current = { body: result.body, version: result.version };
        onStored(result);
        record.current = null;
        current.current = null;
        dirty.current = false;
        typedSince.current = false;
        setSource(result.body);
        setReload((n) => n + 1);
        status("saved");
    }, [page.path, onStored, status]);
    const formatFailed = (error: unknown) => (error as {
        status?: number;
    }).status === 409
        ? "The page changed elsewhere while formatting. Nothing was changed; try again."
        : (error as Error).message;
    const runFormat = useCallback(async () => {
        if (formatState.current.busy)
            return;
        if (!record.current) {
            publish({ ...LIVE_FORMAT_IDLE, error: "This page opens in the Markdown editor; use Autoformat there." });
            return;
        }
        publish({ ...LIVE_FORMAT_IDLE, busy: true });
        setLocked(true);
        const seq = ++formatSeq.current, abort = new AbortController();
        formatAbort.current = abort;
        try {
            await save();
            if (dirty.current || !record.current) {
                if (seq === formatSeq.current)
                    publish({ ...LIVE_FORMAT_IDLE, error: "Save the page first, then format it." });
                return;
            }
            const before = stored.current.body;
            const result = await autoformatText(before, abort.signal);
            if (seq !== formatSeq.current)
                return;
            if (result.body === null) {
                publish({ ...LIVE_FORMAT_IDLE, note: result.note });
                return;
            }
            const body = before.endsWith("\n") && !result.body.endsWith("\n") ? `${result.body}\n` : result.body;
            publish({ ...LIVE_FORMAT_IDLE, busy: true, storing: true });
            await replaceStored(body, "Autoformat");
            undoBody.current = before;
            publish({ ...LIVE_FORMAT_IDLE, note: result.note.replace(/ Check it, then save\.$/, " Saved as a version."), canUndo: true });
        }
        catch (error) {
            console.warn(`earmark wiki: autoformat ${page.path} failed: ${(error as Error).message}`);
            if (seq === formatSeq.current && !(error instanceof AutoformatCancelled))
                publish({ ...LIVE_FORMAT_IDLE, error: formatFailed(error) });
        }
        finally {
            if (seq === formatSeq.current)
                setLocked(false);
            if (formatAbort.current === abort)
                formatAbort.current = null;
        }
    }, [page.path, publish, replaceStored, save]);
    const undoFormat = useCallback(async () => {
        const before = undoBody.current;
        if (before === null || formatState.current.busy)
            return;
        undoBody.current = null;
        publish({ ...LIVE_FORMAT_IDLE, busy: true, storing: true });
        setLocked(true);
        try {
            await replaceStored(before, "Undo autoformat");
            publish({ ...LIVE_FORMAT_IDLE, note: "Autoformat undone. Both versions are in History." });
        }
        catch (error) {
            publish({ ...LIVE_FORMAT_IDLE, error: formatFailed(error) });
        }
        finally {
            setLocked(false);
        }
    }, [publish, replaceStored]);
    const cancelFormat = useCallback(() => {
        if (formatState.current.storing)
            return;
        formatSeq.current++;
        formatAbort.current?.abort();
        formatAbort.current = null;
        setLocked(false);
        publish(LIVE_FORMAT_IDLE);
    }, [publish]);
    const flush = useCallback(async () => {
        if (formatState.current.busy)
            return false;
        for (let round = 0; round < 3; round++) {
            await save();
            if (!dirty.current && !timer.current && !saving.current)
                return true;
        }
        console.info(`earmark wiki: ${page.path}: still unsaved after three saves`);
        return false;
    }, [save, page.path]);
    useEffect(() => {
        bindFormat?.({ run: () => void runFormat(), undo: () => void undoFormat(), cancel: cancelFormat, flush });
        return () => bindFormat?.(null);
    }, [bindFormat, runFormat, undoFormat, cancelFormat, flush]);
    useEffect(() => () => { formatSeq.current++; formatAbort.current?.abort(); }, []);
    const open = useCallback((target: {
        wiki?: string;
        href?: string;
    }) => {
        const href = target.wiki !== undefined ? pageTarget(target.wiki, page.path, paths, true) : linkTarget(target.href || "", page.path, paths);
        if (href.startsWith("#")) {
            void save().then(() => { window.location.hash = href; });
        }
        else
            window.open(href, "_blank", "noopener,noreferrer");
    }, [page.path, paths, save]);
    if (unsupported)
        return <>
    <p className="knowledge-live-note muted small">This page uses Markdown the editor can’t keep exactly, so it opens in the Markdown editor. <button type="button" className="linkish small" onClick={() => onMarkdown(page.body, page.version, false)}>Edit Markdown</button></p>
    <KnowledgeMarkdown body={splitTitle(page.body).rest} current={page.path} paths={paths}/>
  </>;
    return <Suspense fallback={<SkeletonList shape="line" count={8} label="Loading editor"/>}>
    <WikiEditor docKey={`${page.path}#${reload}`} markdown={splitTitle(source).rest} label={`Edit ${page.title || page.path}`} onReady={ready} onChange={change} onOpenLink={open} readOnly={locked} bind={(reader) => { read.current = reader; }}/>
  </Suspense>;
}
