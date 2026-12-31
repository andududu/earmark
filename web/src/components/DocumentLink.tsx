import { useEffect, useState, type ReactNode } from "react";
import { copyText } from "../copy";
import Modal from "./Modal";
import Icon from "./Icon";
type Props = {
    href: string;
    name: string;
    className?: string;
    children: ReactNode;
    "aria-label"?: string;
    "aria-describedby"?: string;
};
export function needsDocumentSheet() {
    return (navigator as Navigator & {
        standalone?: boolean;
    }).standalone === true ||
        (window.matchMedia("(display-mode: standalone)").matches && navigator.maxTouchPoints > 0);
}
export default function DocumentLink({ href, name, children, className, ...attrs }: Props) {
    const [open, setOpen] = useState(false);
    return <>
    <a className={className} href={href} download={name} {...attrs} title={name} onClick={event => {
            if (!needsDocumentSheet())
                return;
            event.preventDefault();
            setOpen(true);
        }}>{children}</a>
    {open && <SaveDocument key={href} href={href} name={name} close={() => setOpen(false)}/>}
  </>;
}
function SaveDocument({ href, name, close }: {
    href: string;
    name: string;
    close: () => void;
}) {
    const [file, setFile] = useState<File>();
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [unsupported, setUnsupported] = useState(!navigator.share);
    const [sharing, setSharing] = useState(false);
    const [copied, setCopied] = useState<boolean>();
    useEffect(() => {
        if (unsupported)
            return;
        const controller = new AbortController();
        const { signal } = controller;
        const load = async () => {
            const response = await fetch(href, { signal, mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store" });
            if (response.status !== 200)
                throw new Error("File unavailable");
            const blob = await response.blob();
            const pdf = /\.pdf$/i.test(name) && await blob.slice(0, 5).text() === "%PDF-";
            const ready = new File([blob], name, { type: pdf ? "application/pdf" : blob.type });
            if (signal.aborted)
                return;
            if (navigator.canShare && !navigator.canShare({ files: [ready] }))
                setUnsupported(true);
            else
                setFile(ready);
        };
        load().catch(() => { if (!signal.aborted)
            setFailed(true); });
        return () => controller.abort();
    }, [href, name, attempt, unsupported]);
    async function share() {
        if (!file || sharing)
            return;
        setSharing(true);
        try {
            await navigator.share({ files: [file] });
            close();
        }
        catch (error) {
            if ((error as Error)?.name !== "AbortError")
                setUnsupported(true);
            setSharing(false);
        }
    }
    return <Modal title="Save document" icon={<Icon name="doc" size={18}/>} onClose={close}>
    <div className="save-document">
      <bdi>{name}</bdi>
      {unsupported ? <>
        <span role="status">To save this file, paste its link into your browser and sign in if asked.</span>
        <button className="btn" onClick={async () => setCopied(await copyText(new URL(href, location.href).href))}>
          {copied ? "Link copied" : "Copy download link"}
        </button>
        {copied === false && <input aria-label="Download link" readOnly value={new URL(href, location.href).href} onFocus={e => e.target.select()}/>}
      </> : failed ? <>
        <span role="alert">Couldn’t download the file. Check your connection and try again.</span>
        <button className="btn" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Try again</button>
      </> : file ? <>
        <span className="muted">Choose “Save to Files” in the share sheet to keep a copy.</span>
        <button className="btn" disabled={sharing} onClick={share}>Save or share</button>
      </> : <span role="status">Preparing file…</span>}
      <button className="btn secondary" onClick={close}>Back</button>
    </div>
  </Modal>;
}
