import { useState, type ReactNode } from "react";
import Modal from "./Modal";
export default function ImageLink({ src, name, className, actions }: {
    src: string;
    name: string;
    className?: string;
    actions?: (close: () => void) => ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const close = () => setOpen(false);
    return <>
    <a className={className} href={src} target="_blank" rel="noreferrer" onClick={e => { if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        setOpen(true);
    } }}>
      <img src={src} alt={name} loading="lazy"/>
    </a>
    {open && <Modal title={name} onClose={close}><img className="image-link-full" src={src} alt={name}/>
      {actions && <div className="image-link-actions">{actions(close)}</div>}</Modal>}
  </>;
}
