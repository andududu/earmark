import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { InputTracker } from "../inputProvenance";
import Icon from "./Icon";
import DictationBar, { DictationButton } from "./DictationBar";
import type { DictationControl } from "../useDictation";
import { useCallPresence } from "../callPresence";
import { lengthNote } from "../messageLimit";
export function useCoarsePointer() {
    const [coarse, setCoarse] = useState(() => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
    useEffect(() => {
        if (typeof matchMedia !== "function")
            return;
        const query = matchMedia("(pointer: coarse)");
        const update = () => setCoarse(query.matches);
        query.addEventListener("change", update);
        return () => query.removeEventListener("change", update);
    }, []);
    return coarse;
}
export interface ComposerFile {
    id: string;
    file: File;
    url: string | null;
}
export default function AgentChatComposer({ id, name, value, onChange, onSend, canSend, locked, hint, status, announceOnly, notice, children, files, onFiles, onRemoveFile, onRecall, reply, onCancelReply, dragging, dictation, call, tracker, limit, onPasteText, accept }: {
    id: string;
    name: string;
    value: string;
    onChange: (value: string) => void;
    onSend: () => void;
    canSend: boolean;
    locked?: boolean;
    hint: string;
    status?: string;
    notice?: string;
    announceOnly?: boolean;
    children?: React.ReactNode;
    files?: ComposerFile[];
    onFiles?: (files: File[]) => void;
    onRemoveFile?: (id: string) => void;
    accept?: string;
    onRecall?: () => boolean;
    reply?: {
        author: string;
        excerpt: string;
    } | null;
    onCancelReply?: () => void;
    dragging?: boolean;
    dictation?: DictationControl;
    call?: {
        onOpen: () => void;
    };
    tracker?: InputTracker;
    limit?: {
        length: number;
        max: number;
        attaches?: boolean;
    };
    onPasteText?: (text: string, after: number) => boolean;
}) {
    const presence = useCallPresence();
    const live = !!call && presence.live;
    const area = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null);
    const composing = useRef(false);
    useEffect(() => { tracker?.attach(area.current); return () => tracker?.detach(); }, [tracker]);
    const enterInsertsNewline = useCoarsePointer();
    const over = !!limit && limit.length > limit.max && !limit.attaches;
    const count = limit ? lengthNote(limit.length, limit.max, limit.attaches) : null;
    const submit = () => { if (!locked && canSend && !over)
        onSend(); };
    useEffect(() => { if (locked)
        composing.current = false; }, [locked]);
    useLayoutEffect(() => {
        const node = area.current;
        if (!node)
            return;
        node.style.height = "auto";
        node.style.height = `${Math.min(node.scrollHeight, 220)}px`;
    }, [value]);
    const replying = reply ? `${reply.author}\n${reply.excerpt}` : "";
    useEffect(() => { if (replying)
        area.current?.focus(); }, [replying]);
    const attach = onFiles && files;
    return <form className={`agent-chat-composer${dragging && attach ? " dragging" : ""}`} onSubmit={event => { event.preventDefault(); submit(); }}>
    <label className="sr-only" htmlFor={id}>Message {name}</label>
    {reply && <div className="agent-chat-replying" role="group" aria-label={`Replying to ${reply.author}`}>
      <Icon name="reply" size={13}/><b>{reply.author}</b><span>{reply.excerpt}</span>
      <button type="button" disabled={locked} aria-label="Cancel reply" onClick={() => { onCancelReply?.(); area.current?.focus(); }}><Icon name="x" size={11}/></button>
    </div>}
    {attach && !!files.length && <ul className="agent-chat-attachments" aria-label="Attachments">
      {files.map(item => <li key={item.id}>
        {item.url ? item.file.type.startsWith("video/") ? <video src={item.url} muted playsInline preload="metadata" aria-hidden="true"/> : <img src={item.url} alt=""/> : <Icon name="clip" size={12}/>}
        <span>{item.file.name}</span>
        <button type="button" disabled={locked} aria-label={`Remove ${item.file.name}`} onClick={() => onRemoveFile?.(item.id)}><Icon name="x" size={11}/></button>
      </li>)}
    </ul>}
    {dictation && dictation.state !== "idle" && <DictationBar state={dictation.state} level={dictation.level} onStop={dictation.onToggle} onCancel={dictation.onCancel}/>}
    <div className="agent-chat-input">
      {attach && <>
        <input ref={picker} disabled={locked} type="file" multiple hidden accept={accept} onChange={event => { if (!locked && event.target.files?.length)
            onFiles(Array.from(event.target.files)); event.target.value = ""; }}/>
        <button type="button" disabled={locked} className="agent-chat-attach" aria-label="Attach files" title="Attach files" onClick={() => picker.current?.click()}><Icon name="clip" size={15}/></button>
      </>}
      {dictation && <DictationButton disabled={locked} control={dictation} className="agent-chat-attach agent-chat-mic"/>}
      {call && <button type="button" className={`agent-chat-attach agent-chat-call${live ? " on" : ""}`} aria-pressed={live} aria-label={live ? "Resident call in progress. Open call" : "Call Resident"} title={live ? "Open the call" : "Call Resident"} onClick={call.onOpen}><Icon name="phone" size={15}/></button>}
      <textarea ref={area} id={id} rows={1} disabled={locked} placeholder={`Message ${name}…`} value={value} aria-invalid={over || undefined} onChange={event => { if (!locked)
        onChange(event.target.value); }} onPaste={attach ? event => {
            if (locked) {
                event.preventDefault();
                return;
            }
            const pasted = Array.from(event.clipboardData.files);
            if (pasted.length) {
                event.preventDefault();
                onFiles(pasted);
                return;
            }
            const text = event.clipboardData.getData("text/plain"), node = event.currentTarget;
            const after = (limit?.length ?? value.length) - Math.abs(node.selectionEnd - node.selectionStart) + text.length;
            if (text && onPasteText?.(text, after))
                event.preventDefault();
        } : undefined} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onKeyDown={event => {
            if (locked) {
                event.preventDefault();
                return;
            }
            if (event.key === "Escape") {
                if (reply && onCancelReply) {
                    onCancelReply();
                    return;
                }
                event.currentTarget.blur();
                return;
            }
            if (event.key === "ArrowUp" && !value && !event.shiftKey && onRecall?.()) {
                event.preventDefault();
                return;
            }
            if (event.key !== "Enter")
                return;
            if (event.metaKey || event.ctrlKey) {
                event.preventDefault();
                submit();
                return;
            }
            if (event.shiftKey || event.altKey)
                return;
            if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
            if (enterInsertsNewline)
                return;
            event.preventDefault();
            submit();
        }}/>
      
      <button className="btn agent-chat-send" disabled={locked || !canSend || over} aria-label="Send" title="Send">
        <Icon name="send" size={15}/>
      </button>
    </div>
    <div className="agent-chat-composer-foot">
      <span className="muted small">{hint}</span>
      {!locked && <span className="muted small agent-chat-keys">{enterInsertsNewline ? "Return makes a new line · send with the button" : "Enter sends · Shift+Enter for a new line"}</span>}
    </div>
    {children}
    {count && <p className={`small agent-chat-count${over ? " over" : ""}`} aria-live="polite">{count}</p>}
    {notice && <p className="small agent-chat-notice">{notice}</p>}
    <p role="status" className={announceOnly ? "small sr-only" : "small"}>{status}</p>
  </form>;
}
