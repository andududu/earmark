import { useState } from "react";
import Icon from "./Icon";
import LongText from "./LongText";
export interface MessageDictation {
    status: "pending" | "cleaned" | "unchanged" | "timeout" | "error" | "rejected" | "skipped";
    cleaned?: string | null;
    edits?: {
        from: string;
        to: string;
    }[] | null;
    mode?: "dry_run" | "on";
}
const EDITS_SHOWN = 8;
const QUIET = new Set(["timeout", "error", "rejected", "skipped"]);
export function dictatedText(body: string, dictation?: MessageDictation | null): string {
    return dictation?.status === "cleaned" && dictation.mode !== "dry_run" && dictation.cleaned ? dictation.cleaned : body;
}
export default function DictatedChip({ dictation, body }: {
    dictation: MessageDictation;
    body: string;
}) {
    const [open, setOpen] = useState(false);
    const dry = dictation.mode === "dry_run", cleaned = dictation.status === "cleaned" && !!dictation.cleaned && dictation.cleaned !== body;
    const other = !cleaned ? null : dry ? { label: "Cleaned", text: dictation.cleaned! } : { label: "Raw", text: body };
    const edits = (dictation.edits ?? []).filter(e => e && typeof e.from === "string" && typeof e.to === "string");
    return <div className="chat-dictated-row">
    <span className="chat-dictated" aria-label="Dictated" title={QUIET.has(dictation.status) ? dictation.status : undefined}>
      <Icon name="mic" size={11}/>Dictated{dry ? " · dry run" : ""}
    </span>
    {dictation.status === "cleaned" && !!edits.length && <span className="chat-dictated-edits" aria-label="Edits">
      {edits.slice(0, EDITS_SHOWN).map((e, i) => <span key={i}>{e.from}→{e.to}</span>)}
      {edits.length > EDITS_SHOWN && <span>+{edits.length - EDITS_SHOWN}</span>}
    </span>}
    {other && <button type="button" className="linkish small" aria-expanded={open} onClick={() => setOpen(!open)}>{other.label}</button>}
    {other && open && <LongText text={other.text} label={other.label === "Raw" ? "raw dictation" : "cleaned dictation"} className="chat-dictated-other"/>}
  </div>;
}
