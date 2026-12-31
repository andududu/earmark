import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useInputTracker } from "../inputProvenance";
import Icon from "./Icon";
import ImageLink from "./ImageLink";
import DocumentLink, { needsDocumentSheet } from "./DocumentLink";
import Modal from "./Modal";
import LongText from "./LongText";
import { useCoarsePointer } from "./AgentChatComposer";
import DictationBar, { DictationButton } from "./DictationBar";
import { useDictation } from "../useDictation";
import { lengthNote } from "../messageLimit";
import { SettingsError } from "../settingsApi";
import { looksLikeSecret, splitSecret } from "../secretShape";
import { dismissForYouQuestion, isYourCallOption, sendForYouAnswer, type ForYouAttachment, type ForYouPreflight, type ForYouQuestion, type ForYouTurn, type ForYouWikiPage } from "./ForYou";
import "./ForYouAnswer.css";
const ANSWER_MAX = 2000;
const REDACTED_ANSWER = "[secret redacted — use Paste a secret]";
const MAX_FILES = 4;
export const SENSITIVE: Record<string, string> = { money: "money", accounts: "accounts", credentials: "credentials", irreversible: "irreversible steps",
    external_disclosure: "sharing outside the fleet" };
export const waitsFor = (reason: string) => SENSITIVE[reason] ?? reason.replace("_", " ");
export type Entry = {
    preflight?: ForYouPreflight;
    at: string;
    who: string;
    body: string;
    self?: boolean;
    files?: ForYouAttachment[];
    note?: string | null;
    label?: string;
    question?: boolean;
    details?: string | null;
    wiki?: ForYouWikiPage[];
};
export const said = (what: string, note: string | null | undefined) => note ? `${what} — ${note}` : `${what}.`;
export function turnEntries(q: ForYouQuestion): Entry[] {
    return (q.thread ?? []).flatMap((t: ForYouTurn): Entry[] => [
        { at: t.asked_at, who: q.asker.name, body: t.question, note: t.context, preflight: t, details: t.details, wiki: t.wiki_pages, label: t.turn ? "Follow-up" : undefined, files: t.attachments, question: true },
        ...(t.went_with_default ? [{ at: t.went_with_default.at, who: q.asker.name, body: said("Went with the default", t.went_with_default.note) }] : []),
        ...(t.answer ? [{ at: t.answer.answered_at, who: "You", body: t.answer.text === "(attached files)" ? "" : t.answer.text, self: true, files: t.answer.attachments }] : []),
        ...(t.applied && t.applied.at !== t.went_with_default?.at ? [{ at: t.applied.at, who: t.applied.name ?? t.applied.by, body: said("Done", t.applied.note) }] : []),
        ...(t.closed ? [{ at: t.closed.at, who: t.closed.name ?? t.closed.by, body: said("Finished", t.closed.note) }] : []),
    ]);
}
export const megabytes = (n: number) => n < 1000000 ? `${Math.max(1, Math.round(n / 1000))} KB` : `${(n / 1000000).toFixed(n < 10000000 ? 1 : 0)} MB`;
export function Attachments({ items }: {
    items: ForYouAttachment[];
}) {
    const firstVideo = items.find(a => a.kind === "video");
    const poster = firstVideo ? items.find(a => a.kind === "image") : undefined;
    return <ul className="for-you-attachments" aria-label="Attachments">{items.filter(a => a !== poster).map(a => <li key={a.url} className={`for-you-attachment ${a.kind}`}>
    {a.kind === "video" ? <video controls playsInline preload="metadata" poster={a === firstVideo ? poster?.url : undefined} src={a.url} aria-label={a.name} style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined}/>
                : a.kind === "image" ? <ImageLink src={a.url} name={a.name}/>
                    : <Document file={a}/>}
    <span className="muted small">{a.name} · {megabytes(a.size)}</span>
  </li>)}</ul>;
}
function Document({ file }: {
    file: ForYouAttachment;
}) {
    const view = `${file.url}${file.url.includes("?") ? "&" : "?"}view=1`;
    const pdf = file.type === "application/pdf", text = /^text\/(plain|markdown)$/.test(file.type);
    const [body, setBody] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    useEffect(() => {
        if (!text)
            return;
        let stopped = false;
        fetch(view, { credentials: "same-origin" }).then(r => r.ok ? r.text() : null).then(t => { if (!stopped)
            setBody(t); }, () => { });
        return () => { stopped = true; };
    }, [view, text]);
    return <div className="for-you-document">
    {pdf && <iframe src={view} title={file.name} className="for-you-pdf"/>}
    {text && body !== null && <LongText text={body} label={file.name}/>}
    <span className="for-you-document-links">
      {(pdf || text) && <a className="btn secondary" href={view} target="_blank" rel="noopener" onClick={event => {
                if (!needsDocumentSheet())
                    return;
                event.preventDefault();
                setOpen(true);
            }}>Open</a>}
      <DocumentLink className="btn secondary" href={file.url} name={file.name}>Download</DocumentLink>
    </span>
    {open && <Modal title={file.name} onClose={() => setOpen(false)}>
      <div className="for-you-document">
        <button className="btn secondary" onClick={() => setOpen(false)}>Back</button>
        {pdf ? <iframe src={view} title={file.name} className="for-you-pdf"/>
                : body !== null ? <LongText text={body} label={file.name}/> : <span>Preview unavailable.</span>}
      </div>
    </Modal>}
  </div>;
}
const toBase64 = (file: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`${file.name} could not be read.`));
    reader.readAsDataURL(file);
});
export default function ForYouReply({ q, csrf, compact = false, onSent, onConflict }: {
    q: ForYouQuestion;
    csrf: string;
    compact?: boolean;
    onSent: (sent: {
        option: string | null;
        text: string;
        files: number;
        secret: boolean;
    }) => void | Promise<void>;
    onConflict?: () => void;
}) {
    const [text, setText] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [note, setNote] = useState("");
    const [sending, setSending] = useState<string | null>(null);
    const answerBox = useRef<HTMLTextAreaElement>(null), tracker = useInputTracker(answerBox);
    const dictation = useDictation({ value: text, onChange: setText, tracker, onError: setError, onNotice: setNote, maxLength: ANSWER_MAX });
    const [picked, setPicked] = useState<File[]>([]);
    const pick = (list: FileList | null) => {
        const next = [...picked, ...Array.from(list ?? [])].slice(0, MAX_FILES);
        const tooBig = next.find(f => f.size > (f.type.startsWith("video/") ? 50000000 : 10000000));
        setError(tooBig ? `${tooBig.name} is too big (10 MB for a picture, 50 MB for a video).` : next.reduce((n, f) => n + f.size, 0) > 60000000 ? "Files are limited to 60 MB in all." : "");
        setPicked(tooBig ? picked : next);
    };
    const over = text.trim().length > ANSWER_MAX, count = lengthNote(text.trim().length, ANSWER_MAX);
    const [secretOpen, setSecretOpen] = useState(false), [secretTitle, setSecretTitle] = useState(""), [secretValue, setSecretValue] = useState("");
    const [secretOption, setSecretOption] = useState<string | null>(null);
    const [warning, setWarning] = useState<{
        option: string | null;
        text: string;
    } | null>(null);
    const openSecret = (value = "", rest?: string, option: string | null = null) => {
        setSecretTitle(t => t || (q.ask ?? q.question).replace(/\s+/g, " ").trim().slice(0, 120));
        setSecretValue(value);
        setSecretOpen(true);
        setSecretOption(option);
        if (rest !== undefined)
            setText(rest);
        setWarning(null);
    };
    const multilineSecret = /[\r\n]/.test(secretValue);
    const closeSecret = () => { setSecretOpen(false); setSecretValue(""); setSecretOption(null); };
    const answer = (option: string | null) => {
        const heard = dictation.finish();
        if (heard === "busy")
            return;
        const go = (final: string) => {
            if (!secretOpen && looksLikeSecret(final)) {
                setWarning({ option, text: final });
                return;
            }
            void send(option, final);
        };
        if (heard === null) {
            go(text);
            return;
        }
        void heard.then(final => { if (final !== null)
            go(final); });
    };
    const saveSecret = () => {
        if (!secretValue || !secretTitle.trim() || picked.length)
            return;
        void send(secretOption, text, { title: secretTitle.trim(), value: secretValue });
    };
    const send = async (option: string | null, text: string, secret?: {
        title: string;
        value: string;
    }, discard = false) => {
        if (!csrf || busy || text.trim().length > ANSWER_MAX)
            return;
        setBusy(true);
        setSending(option);
        setError("");
        setNote("");
        setWarning(null);
        if (discard) {
            dictation.halt();
            setText("");
            setPicked([]);
            tracker.reset();
            closeSecret();
        }
        try {
            const files = secret || discard ? [] : await Promise.all(picked.map(async (f) => ({ name: f.name, data: await toBase64(f) })));
            const noteText = secret ? text.split(secret.value).join(REDACTED_ANSWER) : text;
            const sentText = secret && looksLikeSecret(noteText) ? REDACTED_ANSWER : noteText;
            const result = await sendForYouAnswer(q, { option, text: sentText, files, input: !secret && !discard && sentText.trim() ? tracker.summary() : undefined, secret }, csrf);
            setText("");
            setPicked([]);
            tracker.reset();
            closeSecret();
            await onSent({ option: null, text: secret ? "" : result.redacted ? REDACTED_ANSWER : result.question?.answer?.text ?? "Answer sent", files: files.length, secret: result.saved_to_logins === true });
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : compact ? "Not confirmed. Open the request before answering again." : "Not confirmed. Refresh before answering again.");
            if (e instanceof SettingsError && e.status === 409)
                onConflict?.();
        }
        finally {
            setBusy(false);
            setSending(null);
        }
    };
    const dismiss = async () => {
        if (!csrf || busy)
            return;
        setBusy(true);
        setSending("dismissed");
        setError("");
        setNote("");
        setWarning(null);
        try {
            await dismissForYouQuestion(q, csrf);
            await onSent({ option: "dismissed", text: "", files: 0, secret: false });
        }
        catch (e) {
            setError(e instanceof SettingsError ? e.message : compact ? "Not confirmed. Open the request before dismissing it again." : "Not confirmed. Refresh before dismissing it again.");
            if (e instanceof SettingsError && e.status === 409)
                onConflict?.();
        }
        finally {
            setBusy(false);
            setSending(null);
        }
    };
    const secretKeys = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing)
            return;
        event.preventDefault();
        saveSecret();
    };
    const submit = (event: FormEvent) => { event.preventDefault(); if (secretOpen) {
        saveSecret();
        return;
    } if (text.trim() || picked.length)
        answer(null); };
    const enterInsertsNewline = useCoarsePointer();
    const composing = useRef(false);
    const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key !== "Enter")
            return;
        const go = () => { event.preventDefault(); if (secretOpen) {
            saveSecret();
            return;
        } if ((text.trim() || picked.length) && !busy)
            answer(null); };
        if (event.metaKey || event.ctrlKey) {
            go();
            return;
        }
        if (event.shiftKey || event.altKey)
            return;
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
        if (enterInsertsNewline)
            return;
        go();
    };
    const choices = q.options.filter(option => !isYourCallOption(option));
    const blocked = busy || over || secretOpen;
    const pick1 = (option: string, label: string, title?: string) => compact
        ? <button type="button" key={option} className={`chat-status-pick${option === "your_call" ? " your-call" : ""}`} disabled={blocked} aria-busy={sending === option || undefined} title={title} onClick={() => answer(option)}>
      
      <span className="chat-status-pick-mark" aria-hidden="true">›</span><span>{sending === option ? `${label}…` : label}</span></button>
        : <button type="button" key={option} className="btn secondary" disabled={blocked} onClick={() => answer(option)} title={title}>{label}</button>;
    return <form className={`for-you-reply${compact ? " compact" : ""}`} onSubmit={submit} aria-label={`Reply to ${q.asker.name}`}>
    <div className={compact ? "chat-status-picks" : "for-you-picks"} role={compact ? "group" : undefined} aria-label={compact ? `Answers for ${q.asker.name}` : undefined}>
      {choices.map(option => pick1(option, option))}
      {pick1("your_call", "Your call", "Make the best assumption and carry on")}
      {q.state === "open" && (compact
            ? <button type="button" className="chat-status-pick your-call for-you-dismiss" disabled={blocked} aria-busy={sending === "dismissed" || undefined} title="Close it without answering; the agent is told to drop it" onClick={() => void dismiss()}>
          <span className="chat-status-pick-mark" aria-hidden="true">›</span><span>{sending === "dismissed" ? "Dismiss…" : "Dismiss"}</span></button>
            : <button type="button" className="btn secondary for-you-dismiss" disabled={blocked} title="Close it without answering; the agent is told to drop it" onClick={() => void dismiss()}>Dismiss</button>)}
      {compact && sending !== null && <span className="muted small" role="status">Sending…</span>}
    </div>
    {dictation.control.state !== "idle" && <DictationBar state={dictation.control.state} level={dictation.control.level} onStop={dictation.control.onToggle} onCancel={dictation.control.onCancel}/>}
    <textarea ref={answerBox} aria-label={`Reply to ${q.asker.name}`} placeholder="Reply…" rows={compact ? 2 : 4} aria-invalid={over || undefined} value={text} onChange={e => { dictation.halt(); setText(e.target.value); }} onKeyDown={keys} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} disabled={busy}/>
    {picked.length > 0 && <ul className="for-you-picked" aria-label="Files to send">{picked.map((f, i) => <li key={i} className="chip">{f.name} · {megabytes(f.size)}
      <button type="button" className="linkish" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => setPicked(picked.filter((_, j) => j !== i))}>×</button></li>)}</ul>}
    {!compact && <span className="muted small for-you-keys">{enterInsertsNewline ? "Return makes a new line · send with the button" : "Enter sends · Shift+Enter for a new line"}</span>}
    {warning && <div className="for-you-secret-warning" role="alert">
      <p className="small"><b>This looks like a secret — save it to Logins instead?</b> Send redacted discards this whole reply and sends only “[secret redacted]”. Use Save to Logins instead to keep the secret.</p>
      <div className="for-you-secret-buttons">
        <button type="button" className="btn" onClick={() => { const split = splitSecret(warning.text); openSecret(split?.value ?? "", split ? split.rest : warning.text, warning.option); }}>Save to Logins instead</button>
        <button type="button" className="btn secondary" onClick={() => void send(null, REDACTED_ANSWER, undefined, true)}>Send redacted</button>
        <button type="button" className="linkish small" onClick={() => setWarning(null)}>Keep editing</button>
      </div>
    </div>}
    {secretOpen && <fieldset className="for-you-secret" aria-label="Paste a secret" disabled={busy}>
      <legend className="small">Paste a secret</legend>
      <label className="small">Name in Logins<input type="text" value={secretTitle} maxLength={200} onChange={e => setSecretTitle(e.target.value)} onKeyDown={secretKeys}/></label>
      <label className="small">Secret<input type="password" value={multilineSecret ? "" : secretValue} readOnly={multilineSecret} placeholder={multilineSecret ? "Multiline secret ready to save" : undefined} autoComplete="off" spellCheck={false} data-1p-ignore="true" data-lpignore="true" onPaste={e => { const value = e.clipboardData.getData("text/plain").replace(/[\r\n]+$/, ""); if (/[\r\n]/.test(value)) {
            e.preventDefault();
            setSecretValue(value);
        } }} onChange={e => setSecretValue(e.target.value)} onKeyDown={secretKeys}/></label>
      {multilineSecret && <p className="muted small">Multiline secret ready to save. Cancel to replace it.</p>}
      <p className="muted small">Saved to Settings → Logins. {q.asker.name} sees only its name and item id, and fetches it from the vault. Anything in the reply box goes along as a note.{picked.length > 0 && " Remove the attached files first; send them in a separate answer."}</p>
      <div className="for-you-secret-buttons">
        <button type="button" className="btn" disabled={busy || !secretValue || !secretTitle.trim() || over || picked.length > 0} onClick={saveSecret}>Save to Logins and answer</button>
        <button type="button" className="linkish small" onClick={closeSecret}>Cancel</button>
      </div>
    </fieldset>}
    <div className="for-you-reply-actions">
      {!secretOpen && <button type="button" className="btn secondary for-you-paste-secret" disabled={busy} onClick={() => openSecret()} aria-label={compact ? "Paste a secret" : undefined} title={compact ? "Paste a secret" : undefined}>{compact ? <Icon name="key" size={14}/> : "Paste a secret"}</button>}
      <label className={`btn secondary for-you-attach ${busy || picked.length >= MAX_FILES ? "disabled" : ""}`} title={compact ? "Attach pictures or video" : undefined}>{compact ? <Icon name="clip" size={14}/> : "Attach"}<input type="file" hidden multiple accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime" disabled={busy || picked.length >= MAX_FILES} aria-label="Attach pictures or video" onChange={e => { pick(e.target.files); e.target.value = ""; }}/></label>
      <DictationButton control={dictation.control} className="btn secondary for-you-mic" disabled={busy}/>
      <button className="btn for-you-send" type="submit" disabled={busy || over || (!text.trim() && !picked.length)}><Icon name="send" size={14}/>Send</button></div>
    {count && <p className={`small for-you-count${over ? " over" : ""}`} aria-live="polite">{count}</p>}
    {error && <p role="alert" className="small for-you-error">{error}</p>}
    {note && !error && <p role="status" className="small for-you-note">{note}</p>}
  </form>;
}
