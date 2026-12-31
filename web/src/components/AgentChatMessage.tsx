import AgentName from "./AgentName";
import type { LedgerAgent } from "../api";
import ImageLink from "./ImageLink";
import DocumentLink from "./DocumentLink";
import OpenInPanel from "./OpenInPanel";
import type { InputSummary } from "../inputProvenance";
import type { DictationEvidence } from "../dictationSegments";
import DictatedChip, { dictatedText, type MessageDictation } from "./DictatedChip";
import { memo, useId, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import Icon from "./Icon";
import { copyText } from "../copy";
import { latestNarration, toolHint, toolSteps } from "../chatGroups";
import type { ChatEntry } from "../../../src/agent-chat";
import { parseReply, type ChatReply } from "../../../src/chat-reply";
import { speechPlayer, useMessageSpeech } from "../messageSpeech";
import type { WakeLine } from "../wakeDelivery";
export type Delivery = "sending" | "saved" | "refused" | "unconfirmed";
export type ChatRow = ChatEntry & {
    delivery?: Delivery;
    detail?: string;
    draft?: string;
    input?: InputSummary;
    dictation?: DictationEvidence;
    dictated?: MessageDictation;
    automated?: boolean;
    sinceId?: number;
    replyTo?: number;
    receipt?: Receipt;
    receiptAt?: string | null;
    wake?: WakeLine;
    via?: string;
    files?: ChatFile[];
    clientKey?: string;
    uploads?: string[];
    sendFiles?: File[];
    typed?: string;
};
export type Receipt = "sent" | "delivered" | "seen" | "answered" | "closed" | "replaced";
export interface ChatFile {
    name: string;
    type: string;
    url: string | null;
    image: boolean;
    video?: boolean;
    error?: string;
}
const RECEIPT: Record<Receipt, string> = {
    sent: "Sent", delivered: "Delivered", seen: "Seen", answered: "Answered", closed: "Closed without a reply", replaced: "Edited",
};
const RECEIPT_TITLE: Record<Receipt, string> = {
    sent: "In Resident’s inbox. Not read yet.", delivered: "Queued into Resident’s running turn.", seen: "Resident read it.", answered: "Resident answered.",
    closed: "Closed without a reply.", replaced: "Replaced by an edit.",
};
const MARKDOWN = {
    img: ({ src, alt }: {
        src?: string;
        alt?: string;
    }) => <a href={src} target="_blank" rel="noreferrer">{alt || "Image attachment"}</a>,
    a: ({ href, children }: {
        href?: string;
        children?: React.ReactNode;
    }) => <><a href={href}>{children}</a><OpenInPanel href={href} label={typeof children === "string" ? children : undefined}/></>,
    code: ({ children, className }: {
        children?: React.ReactNode;
        className?: string;
    }) => {
        const text = typeof children === "string" ? children.trim() : null;
        return text && !className && codeUrl(text)
            ? <><a href={text}><code>{children}</code></a><OpenInPanel href={text} label={text}/></>
            : <code className={className}>{children}</code>;
    },
};
export function codeUrl(text: string): string | null {
    if (!/^https?:\/\/[^\s`<>"']+$/i.test(text))
        return null;
    try {
        const url = new URL(text);
        return url.protocol === "http:" || url.protocol === "https:" ? text : null;
    }
    catch {
        return null;
    }
}
const PLUGINS = [remarkGfm];
const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const DELIVERY: Record<Delivery, {
    text: string;
    title: string;
}> = {
    sending: { text: "Sending…", title: "On its way to the hub." },
    saved: { text: "Sent", title: "Saved to the inbox. Not yet read." },
    refused: { text: "Not sent", title: "The hub refused it. Nothing was saved." },
    unconfirmed: { text: "Delivery unconfirmed", title: "May or may not be saved. Check before resending." },
};
export function plainStatus(row: Pick<ChatRow, "delivery" | "receipt" | "detail" | "draft" | "wake">): string | null {
    if (row.detail || row.draft || (row.delivery && row.delivery !== "saved"))
        return null;
    return row.receipt ? RECEIPT[row.receipt] : row.wake ? row.wake.text : row.delivery ? DELIVERY[row.delivery].text : null;
}
export const runStatus = (row: ChatRow, next: ChatRow | undefined) => (next && continues(row, next) ? plainStatus(next) : null);
function ToolActivity({ row }: {
    row: ChatRow;
}) {
    const [open, setOpen] = useState(false);
    return <details className="agent-chat-tool" open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
    <summary><Icon name="chevron" size={11}/><span>{row.label || "Tool activity"}</span></summary>
    {open && <>
      <pre>{row.text}</pre>
      {row.clipped && <small>Shortened.</small>}
    </>}
  </details>;
}
function PlatformNotice({ row }: {
    row: ChatRow;
}) {
    const [open, setOpen] = useState(false);
    return <details className="agent-chat-platform" open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
    <summary><span>· {row.platform}</span>{row.at && <time dateTime={row.at}>{clock(row.at)}</time>}</summary>
    {open && <pre>{row.text}</pre>}
  </details>;
}
export const ToolRun = memo(function ToolRun({ steps, replied = false }: {
    steps: ChatRow[];
    replied?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const hint = toolHint(steps), said = replied ? "" : latestNarration(steps), count = toolSteps(steps);
    return <details className="agent-chat-tools" open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
    <summary><Icon name="chevron" size={11}/><span>{count ? `${count} tool ${count === 1 ? "step" : "steps"}` : "Session note"}{hint && <span className="agent-chat-tools-hint"> · {hint}</span>}{said && <span className="agent-chat-tools-said"> · {said}</span>}</span></summary>
    {open && steps.map(step => step.role === "tool" ? <ToolActivity key={step.id} row={step}/>
            : <div key={step.id} className="agent-chat-tools-narration"><ReactMarkdown remarkPlugins={PLUGINS} components={MARKDOWN}>{step.text}</ReactMarkdown></div>)}
  </details>;
});
export function continues(previous: ChatRow | undefined, row: ChatRow) {
    if (!previous || previous.role !== row.role || row.role === "tool" || previous.platform || row.platform)
        return false;
    if (speaker(previous) !== speaker(row))
        return false;
    if (!previous.at || !row.at)
        return true;
    return Math.abs(Date.parse(row.at) - Date.parse(previous.at)) < 5 * 60000;
}
const speaker = (row: ChatRow) => row.role !== "user" ? row.label ?? "agent" : row.id.startsWith("mail-") || row.id.startsWith("pending-") ? "owner" : "session";
export const attachedOnly = (text: string) => /^Attached (1 file|\d+ files)\.$/.test(text.trim());
function FileCard({ file }: {
    file: ChatFile;
}) {
    const detail = useId();
    const extension = /\.([a-z0-9]{1,10})$/i.exec(file.name)?.[1].toUpperCase();
    const content = <>
    <span className="chat-file-icon"><Icon name={file.url ? "doc" : "alert"} size={20}/></span>
    <span className="chat-file-info">
      <bdi className="chat-file-name">{file.name}</bdi>
      <span className="chat-file-detail" id={detail}>{file.url ? (extension ? extension + " · Download" : "Download file") : file.error || "Unavailable"}</span>
    </span>
    {file.url && <Icon name="download" size={17}/>}
  </>;
    return file.url
        ? <DocumentLink className="agent-chat-file" href={file.url} name={file.name} aria-label={file.name} aria-describedby={detail}>{content}</DocumentLink>
        : <span className="agent-chat-file missing" title={file.name}>{content}</span>;
}
function Files({ files }: {
    files: ChatFile[];
}) {
    return <div className="agent-chat-files">
    {files.map((file, i) => file.video && file.url
            ? <video key={i} className="agent-chat-video" src={file.url} controls playsInline preload="metadata" aria-label={file.name}/>
            : file.image && file.url
                ? <ImageLink key={i} className="agent-chat-image" src={file.url} name={file.name}/>
                : <FileCard key={i} file={file}/>)}
  </div>;
}
function useReplyGesture(onReply: (() => void) | undefined) {
    const start = useRef<{
        x: number;
        y: number;
        timer: number;
        done: boolean;
    } | null>(null);
    const [offset, setOffset] = useState(0);
    if (!onReply)
        return { offset: 0, handlers: {} };
    const end = () => { if (start.current)
        clearTimeout(start.current.timer); start.current = null; setOffset(0); };
    return { offset, handlers: {
            onTouchStart: (event: React.TouchEvent) => {
                if (event.touches.length !== 1)
                    return;
                if (!event.currentTarget.contains(event.target as Node))
                    return;
                if ((event.target as Element).closest?.("pre, table"))
                    return;
                const touch = event.touches[0];
                const state = { x: touch.clientX, y: touch.clientY, done: false, timer: 0 };
                state.timer = window.setTimeout(() => { if (start.current === state && !state.done) {
                    state.done = true;
                    onReply();
                } }, 550);
                start.current = state;
            },
            onTouchMove: (event: React.TouchEvent) => {
                const state = start.current;
                if (!state || state.done)
                    return;
                const dx = event.touches[0].clientX - state.x, dy = event.touches[0].clientY - state.y;
                if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
                    end();
                    return;
                }
                clearTimeout(state.timer);
                if (dx > 0)
                    setOffset(Math.min(dx, 72));
                if (dx > 64) {
                    state.done = true;
                    onReply();
                }
            },
            onTouchEnd: end, onTouchCancel: end,
        } };
}
function SpeakButton({ row, csrf, floating }: {
    row: ChatRow;
    csrf: () => string | null;
    floating?: boolean;
}) {
    const { phase } = useMessageSpeech(row.id);
    const busy = phase !== "idle";
    return <button type="button" className={`agent-chat-speak${floating ? " floating" : ""}${busy ? ` ${phase}` : ""}`} aria-pressed={busy} aria-label={busy ? "Stop reading aloud" : "Read aloud"} title={busy ? "Stop" : "Read aloud"} onClick={() => speechPlayer.toggle(row.id, row.text, csrf())}>
    <Icon name={busy ? "stop" : "speaker"} size={13}/>
  </button>;
}
function SpeakError({ row }: {
    row: ChatRow;
}) {
    const { error } = useMessageSpeech(row.id);
    return error ? <p role="alert" className="agent-chat-speak-error">{error}</p> : null;
}
function CopyButton({ text }: {
    text: string;
}) {
    const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
    const timer = useRef<number | undefined>(undefined);
    const label = state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy message";
    return <button type="button" className={`agent-chat-copy${state !== "idle" ? ` ${state}` : ""}`} aria-label={label} title={label} onClick={async () => {
            const ok = await copyText(text);
            setState(ok ? "copied" : "failed");
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setState("idle"), 1500);
        }}>
    <Icon name={state === "copied" ? "check" : "copy"} size={14}/></button>;
}
function AgentChatMessage({ row, name, agent, grouped, nextStatus, onRecover, onDismiss, onRetry, onReply, onJump, onSpeak }: {
    row: ChatRow;
    name: string;
    agent?: LedgerAgent;
    grouped?: boolean;
    nextStatus?: string | null;
    onRecover?: (row: ChatRow) => void;
    onDismiss?: (row: ChatRow) => void;
    onRetry?: (row: ChatRow) => void;
    onReply?: (row: ChatRow) => void;
    onJump?: (reply: ChatReply, from: string) => void;
    onSpeak?: () => string | null;
}) {
    const replyable = onReply && !row.delivery?.match(/^(sending|refused|unconfirmed)$/) && row.role !== "tool" && !row.platform;
    const gesture = useReplyGesture(replyable ? () => onReply(row) : undefined);
    if (row.role === "tool")
        return <ToolActivity row={row}/>;
    if (row.platform)
        return <PlatformNotice row={row}/>;
    const shown = speaker(row) === "owner" ? dictatedText(row.text, row.dictated) : row.text;
    const reply = speaker(row) === "owner" ? parseReply(shown) : null;
    const repeated = !!nextStatus && plainStatus(row) === nextStatus;
    const delivery = repeated ? undefined : row.delivery && row.delivery !== "saved" ? DELIVERY[row.delivery]
        : row.receipt ? { text: RECEIPT[row.receipt], title: RECEIPT_TITLE[row.receipt] + (row.receiptAt ? ` ${clock(row.receiptAt)}` : "") }
            : row.wake ? row.wake : row.delivery && DELIVERY[row.delivery];
    const wakeShown = !!delivery && !!row.wake && delivery === row.wake;
    const speakable = !!onSpeak && row.role === "assistant" && !!row.text.trim();
    const actions = (row.delivery === "unconfirmed" && !!row.clientKey && !!onRetry) || (!!row.draft && (!!onRecover || !!onDismiss));
    const inlineStatus = !!delivery && !grouped && !row.detail && !actions && !(wakeShown && row.wake!.tone !== "delivered");
    const receiptClass = row.receipt && (!row.delivery || row.delivery === "saved") ? ` ${row.receipt}` : wakeShown ? ` wake ${row.wake!.tone}` : "";
    return <article data-row={row.id} className={`agent-chat-message ${row.role}${row.delivery ? ` ${row.delivery}` : ""}${grouped ? " grouped" : ""}`} {...gesture.handlers} style={gesture.offset ? { transform: `translateX(${gesture.offset}px)` } : undefined}>
    {!grouped && <div className="agent-chat-byline">
      <b>{row.role === "user" ? (speaker(row) === "owner" ? "You" : "Session input") : row.label || <AgentName name={name} agent={agent} decorated={!!agent}/>}</b>
      {speakable && <SpeakButton row={row} csrf={onSpeak!}/>}
      {row.via && <span className="agent-chat-via">via {row.via}</span>}
      
      {row.role === "assistant" && !!agent?.external && <span className="chat-guest-origin" title="Written by an external guest, not by you or your agents">External guest</span>}
      {row.at && <time dateTime={row.at}>{clock(row.at)}</time>}
      {row.automated && <span className="chat-owner-automated" title="Typed in a way that looks like an agent, not you">Possibly automated</span>}
      {inlineStatus && <span className={`agent-chat-delivery inline${receiptClass}`} title={delivery!.title}>{delivery!.text}</span>}
    </div>}
    {reply && <button type="button" className="agent-chat-replyref" title="Show the message this replies to" onClick={() => onJump?.(reply, row.id)}>
      <Icon name="reply" size={12}/><b>{reply.author}</b><span>{reply.quote.split("\n").find(line => line.trim()) ?? ""}</span>
    </button>}
    {!(row.files?.length && attachedOnly(reply ? reply.body : shown)) && <div className="agent-chat-body">
      <ReactMarkdown remarkPlugins={PLUGINS} components={MARKDOWN}>{reply ? reply.body : shown}</ReactMarkdown>
    </div>}
    {row.dictated && speaker(row) === "owner" && <DictatedChip dictation={row.dictated} body={reply ? parseReply(row.text)?.body ?? row.text : row.text}/>}
    {replyable && <button type="button" className="agent-chat-reply" aria-label="Reply" title="Reply" onClick={() => onReply(row)}><Icon name="reply" size={14}/></button>}
    {!!(reply ? reply.body : shown).trim() && <CopyButton text={reply ? reply.body : shown}/>}
    {!!row.files?.length && <Files files={row.files}/>}
    {row.automated && grouped && <span className="chat-owner-automated" title="Typed in a way that looks like an agent, not you">Possibly automated</span>}
    {row.clipped && <small>Shortened.</small>}
    {speakable && grouped && <SpeakButton row={row} csrf={onSpeak!} floating/>}
    {speakable && <SpeakError row={row}/>}
    {delivery && !inlineStatus && <p className={`agent-chat-delivery${receiptClass}`} title={delivery.title}>
      {delivery.text}
      {row.detail && <span> · {row.detail}</span>}
      
      
      {row.delivery === "unconfirmed" && row.clientKey && onRetry && <button type="button" className="btn secondary small" onClick={() => onRetry(row)}>Retry</button>}
      {row.draft && onRecover && <button type="button" className="btn secondary small" onClick={() => onRecover(row)}>Put it back in the composer</button>}
      {row.draft && onDismiss && <button type="button" className="btn secondary small" onClick={() => onDismiss(row)}>Dismiss</button>}
    </p>}
  </article>;
}
export default memo(AgentChatMessage);
