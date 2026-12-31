import type Database from "better-sqlite3";
export const CLAUDE_ARTIFACT_LINK = /\b(?:claude\.ai\/(?:code\/|public\/)?|claude\.site\/)artifacts?\/[A-Za-z0-9_-]{6,}/i;
export const ARTIFACT_NOTICE_GAP_MS = 2 * 60000;
export function hasClaudeArtifactLink(text: string): boolean { return CLAUDE_ARTIFACT_LINK.test(text); }
export function artifactNoticeBody(_where: string): string { return ""; }
export function noticeClaudeArtifactLink(_db: Database.Database, _input: {
 from: string; text: string; where: string; replyTo?: number | null; now?: number;
}): number | null { return null; }
