import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import type { OutputChunk } from "rollup";
import { createHash } from "node:crypto";
import { shellHeader, skeletonKindForHash, skeletonMarkup, type PageSkeletonKind } from "./src/bootSkeleton";
const KINDS: PageSkeletonKind[] = ["surface", "wiki", "chats", "messages", "for-you", "map"];
function skipDicebearValidators(): Plugin {
    const stub = "\0dicebear-validator-stub";
    return {
        name: "earmark:skip-dicebear-validators",
        enforce: "pre",
        resolveId(source, importer) {
            if (importer?.includes("@dicebear") && /\/Validator\/(Style|Options)Validator\.js$/.test(source))
                return stub;
            return null;
        },
        load(id) {
            if (id !== stub)
                return null;
            return "const noop = { validate() {} };\nexport const StyleValidator = noop, OptionsValidator = noop;";
        },
    };
}
function buildStamp(): Plugin {
    return {
        name: "earmark:build-stamp",
        apply: "build",
        transformIndexHtml: { order: "post", handler(html, ctx) {
                const files = Object.keys(ctx.bundle ?? {}).sort().join("\n");
                const id = createHash("sha256").update(html).update(files).digest("hex").slice(0, 16);
                return [{ tag: "meta", injectTo: "head-prepend", attrs: { name: "earmark-build", content: id } }];
            } },
    };
}
const PAGE_CHUNKS: Record<string, string> = {
    chats: "pages/ChatWorkspace.tsx", messages: "pages/Messages.tsx", wiki: "pages/Knowledge.tsx", operations: "pages/Operations.tsx",
    stats: "pages/Stats.tsx", settings: "pages/Settings.tsx", status: "pages/PhoneStatus.tsx", forYou: "pages/ForYouPage.tsx",
};
function earlyAssets(): Plugin {
    return {
        name: "earmark:early-assets",
        apply: "build",
        transformIndexHtml: { order: "post", handler(_html, ctx) {
                const bundle = ctx.bundle;
                if (!bundle)
                    return [];
                const chunks = Object.values(bundle).filter((c): c is OutputChunk => c.type === "chunk");
                const entry = chunks.find(c => c.isEntry);
                const files = (chunk: OutputChunk, seen = new Set<string>()): string[] => {
                    if (seen.has(chunk.fileName) || chunk === entry)
                        return [];
                    seen.add(chunk.fileName);
                    const css = [...(chunk.viteMetadata?.importedCss ?? [])];
                    return [chunk.fileName, ...css, ...chunk.imports.flatMap(name => { const dep = bundle[name]; return dep?.type === "chunk" ? files(dep, seen) : []; })];
                };
                const map: Record<string, string[]> = {};
                for (const [key, source] of Object.entries(PAGE_CHUNKS)) {
                    const chunk = chunks.find(c => c.facadeModuleId?.endsWith("/src/" + source));
                    if (chunk)
                        map[key] = [...new Set(files(chunk))].map(f => "/" + f);
                }
                const font = Object.keys(bundle).find(name => /\/geist-latin-wght-normal-[\w-]+\.woff2$/.test(name));
                const placeholders = Object.fromEntries(KINDS.map(kind => [kind, skeletonMarkup(kind)]));
                const paint = `(function(){var root=document.getElementById("root");if(!root||root.firstChild)return;try{var w=+localStorage.getItem("earmark.chat.sidebarWidth");if(w>=220&&w<=440)document.documentElement.style.setProperty("--chat-sidebar",w+"px");}catch(e){}var kinds=${JSON.stringify(placeholders)};root.innerHTML=${JSON.stringify(shellHeader)}+kinds[(${skeletonKindForHash.toString()})(location.hash)];})();`;
                return [
                    { tag: "script", injectTo: "body", children: paint },
                    { tag: "script", injectTo: "head-prepend", children: `window.__earmarkChunks=${JSON.stringify(map)};` },
                    ...(font ? [{ tag: "link", injectTo: "head" as const, attrs: { rel: "preload", as: "font", type: "font/woff2", crossorigin: "", href: "/" + font } }] : []),
                ];
            } },
    };
}
export default defineConfig({
    plugins: [react(), skipDicebearValidators(), buildStamp(), earlyAssets()],
    server: {
        proxy: { "/api": "http://127.0.0.1:4747" },
    },
    build: { outDir: "dist" },
});
