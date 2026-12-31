export const knowledgeHref = (path: string, anchor = "") => `#wiki?path=${encodeURIComponent(path)}${anchor ? `&anchor=${encodeURIComponent(anchor)}` : ""}`;
export const knowledgeSpaceHref = (space: string) => `#wiki?space=${encodeURIComponent(space)}`;
