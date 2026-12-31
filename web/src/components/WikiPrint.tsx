import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { KnowledgePage } from "../api";
import { pdfFileTitle, printParts } from "../wikiPrint";
import KnowledgeMarkdown from "./KnowledgeMarkdown";
import "./wiki-print.css";
export default function WikiPrint({ page, paths, onDone }: {
    page: KnowledgePage;
    paths: string[];
    onDone: () => void;
}) {
    const { title, body } = printParts(page.body, page.title || "");
    useEffect(() => {
        const root = document.documentElement, before = document.title;
        let done = false, frame = 0;
        const finish = () => {
            if (done)
                return;
            done = true;
            root.classList.remove("wiki-printing");
            document.title = before;
            window.removeEventListener("afterprint", finish);
            console.info(`earmark wiki: export ${page.path} print dialog closed`);
            onDone();
        };
        root.classList.add("wiki-printing");
        document.title = pdfFileTitle(title);
        window.addEventListener("afterprint", finish);
        const fonts = (document as Document & {
            fonts?: {
                ready: Promise<unknown>;
            };
        }).fonts?.ready ?? Promise.resolve();
        void fonts.then(() => {
            if (done)
                return;
            frame = requestAnimationFrame(() => {
                if (done)
                    return;
                console.info(`earmark wiki: export ${page.path} at ${page.version.slice(0, 8)}: opening the print dialog`);
                try {
                    window.print();
                }
                catch (error) {
                    console.warn(`earmark wiki: export ${page.path}: print failed: ${(error as Error).message}`);
                    finish();
                }
            });
        });
        return () => { cancelAnimationFrame(frame); if (!done) {
            done = true;
            root.classList.remove("wiki-printing");
            document.title = before;
            window.removeEventListener("afterprint", finish);
        } };
    }, [page.path, page.version]);
    return createPortal(<div id="wiki-print-root" aria-hidden="true">
    <article className="wiki-print">
      <h1>{title}</h1>
      <KnowledgeMarkdown body={body} current={page.path} paths={paths}/>
    </article>
  </div>, document.body);
}
