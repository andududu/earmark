import { useState, type ReactNode } from "react";
export default function LongText({ text, label = "text", mono = false, className = "", children }: {
    text: string;
    label?: string;
    mono?: boolean;
    className?: string;
    children?: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const long = text.length > 160 || text.split("\n").length > 2;
    return <div className={`long-text ${mono ? "mono" : ""} ${long && !open ? "clamped" : ""} ${className}`}>
    <div className="long-text-body">{children ?? text}</div>
    {long && <button type="button" className="linkish small long-text-toggle" aria-expanded={open} aria-label={`${open ? "Collapse" : "Expand"} ${label}`} onClick={() => setOpen(!open)}>{open ? "Collapse" : "Expand"}</button>}
  </div>;
}
