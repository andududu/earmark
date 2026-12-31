import { agentProjectIdSql } from "./agent-project.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import type { DB } from "./db.js";
import { basicUser, cookieUser } from "./auth.js";
import { agentOriginRefusal, agentOriginText, ensureOwnerInputSchema, ownerProvenance, recordOwnerInput, type OwnerProvenance } from "./owner-input.js";
import { browserCsrf, ownerBrowserSession, sameBrowserOrigin, validBrowserCsrf, verifiedBrowserOrigin, type BrowserOriginPolicy } from "./browser-security.js";
import { recordMessage } from "./team-space.js";
import { captureResidentLedgerMessage } from "./resident-api.js";
import { queueAutomaticMessageWakes } from "./wake-requests.js";
import { OWNER_PASSWORD_IS, residentHandles } from "./owner-conversation.js";
import { redactCredentials } from "./wiki-upkeep.js";
import type { OwnerSecretSave } from "./vault-logins.js";
import { ignoredSession } from "./ignore.js";
import { pagePath, type KnowledgeStore } from "./knowledge.js";
import { mountForYouUpdates, unseenUpdateCount } from "./for-you-updates.js";
import { bodyLimit } from "hono/body-limit";
import fs from "node:fs";
import path from "node:path";
import { AGENT_FILE_LIMITS, Fault, prepare, serveStoredFile, writeBatch, type Prepared } from "./agent-files.js";
import { resolveTrustedInternalActor, recheckTrustedInternalActor, type TrustedInternalActor } from "./trusted-internal-actor.js";
import { forYouTheme, forYouResurfaceAt, pinnedForYouTheme } from "./for-you-metadata.js";
import { mountForYouOwed } from "./for-you-owed.js";
import { residentSecretAllows, RESIDENT_SECRET_HEADER } from "./resident-secret.js";
import type { ResidentProfile } from "./resident-store.js";
import type { ResidentNotificationInput } from "./resident-notifications.js";
export type AssistantRelay = "note" | "chat" | "off";
type Row = Record<string, any>;
const BASE = "/api/v1/ledger/for-you";
export const FOR_YOU_REASONS = ["money", "accounts", "credentials", "irreversible", "external_disclosure", "preference", "blocked"] as const;
export type ForYouReason = (typeof FOR_YOU_REASONS)[number];
export const FOR_YOU_BOUNDARIES = ["money", "publication", "os_login_prompt", "guest_disclosure", "credentials_access", "account_security", "owner_preference"] as const;
export type ForYouPreflight = {
    evidence: (string | number)[];
    authority: string;
    default: string;
    ask: string;
    boundary: (typeof FOR_YOU_BOUNDARIES)[number];
    sensitive?: boolean;
};
export const multipleForYouQuestions = (ask: string): boolean => (ask.match(/[?？؟]/g)?.length ?? 0) > 1 || /\b(?:and|also|then)\s+(?:can|could|should|would|will|do|does|is|are|what|which|who|where|when|why|how)\b/i.test(ask);
export type ForYouFieldError = {
    field: string;
    message: string;
    accepted?: readonly (string | boolean)[];
    min?: number;
    max?: number;
    got?: number;
    expected?: string;
    requires?: {
        field: string;
        expected: string;
        when: readonly string[];
    };
};
const sizeOf = (value: unknown, collapse = true): {
    got?: number;
} => typeof value === "string"
    ? { got: Array.from(collapse ? value.replace(/\s+/g, " ").trim() : value.trim()).length }
    : Array.isArray(value) ? { got: value.length } : {};
const fieldOf = (message: string) => message.split(/[: ]/)[0];
function parsePreflight(b: Row): ForYouPreflight | {
    errors: ForYouFieldError[];
} {
    const errors: ForYouFieldError[] = [];
    const evidence = b.evidence;
    if (!Array.isArray(evidence) || !evidence.length || evidence.length > 10 || evidence.some(e => !(Number.isSafeInteger(e) && e > 0) && !(typeof e === "string" && !!oneLine(e, 500))))
        errors.push({ field: "evidence", message: "evidence: add 1–10 message ids or links you read.", min: 1, max: 10, ...sizeOf(evidence) });
    const authority = longText(b.authority, 1000);
    if (!authority)
        errors.push({ field: "authority", message: 'authority: add the owner grant or rule you checked, or "none".', max: 1000, ...sizeOf(b.authority, false) });
    const fallback = longText(b.default, 1000);
    if (!fallback)
        errors.push({ field: "default", message: "default: add a non-empty safe reversible action without an answer.", max: 1000, ...sizeOf(b.default, false) });
    const ask = oneLine(b.ask, MAX.question);
    if (!ask)
        errors.push({ field: "ask", message: `ask: add one irreducible question, 1–${MAX.question} characters.`, min: 1, max: MAX.question, ...sizeOf(b.ask) });
    else if (multipleForYouQuestions(ask))
        errors.push({ field: "ask", message: "ask: keep one irreducible question." });
    if (!FOR_YOU_BOUNDARIES.includes(b.boundary))
        errors.push({ field: "boundary", message: `boundary: add one of ${FOR_YOU_BOUNDARIES.join(", ")}.`, accepted: FOR_YOU_BOUNDARIES });
    if (errors.length)
        return { errors };
    return { evidence: evidence.map((e: string | number) => typeof e === "string" ? e.trim() : e), authority: authority!, default: fallback!, ask: ask!, boundary: b.boundary };
}
const preflightFields = (input: ForYouInput) => input.ask === undefined ? null : ({ evidence: input.evidence, authority: input.authority, default: input.default, ask: input.ask, boundary: input.boundary, ...(input.sensitive ? { sensitive: true } : {}) });
const preflightOf = (r: Row): ForYouPreflight | null => r.preflight_json ? JSON.parse(r.preflight_json) : null;
export const FOR_YOU_SENSITIVE: readonly ForYouReason[] = ["money", "accounts", "credentials", "irreversible", "external_disclosure"];
export const FOR_YOU_WAIT = "I'll wait";
export function sensitiveForYou(input: {
    reason?: unknown;
    boundary?: unknown;
    sensitive?: unknown;
    preflight_json?: string | null;
}): boolean {
    const boundary = input.boundary ?? preflightOf(input)?.boundary;
    return input.sensitive === true || preflightOf(input)?.sensitive === true || FOR_YOU_SENSITIVE.includes(input.reason as ForYouReason) ||
        FOR_YOU_BOUNDARIES.includes(boundary as ForYouPreflight["boundary"]) && boundary !== "owner_preference";
}
function sensitiveLabel(input: Row): string {
    return String(FOR_YOU_SENSITIVE.includes(input.reason) ? input.reason : input.boundary ?? preflightOf(input)?.boundary ?? "this decision").replace(/_/g, " ");
}
export const FOR_YOU_ACTIONS = {
    ask_siteowner: "only Owner can settle it: it passed every rule and is in their For you list",
    post_status: "it is a status, progress or quota note, not a question; it belongs in the agent's status",
    answer_from_wiki: "Shared wiki pages may already settle it; the agent reads them before asking",
    duplicate: "the same question is already open; the agent joins it and gets the same answer",
    already_answered: "Owner already answered the same question; the agent gets that answer instead of asking again",
    fix_and_retry: "add the named preflight fields and ask again; this refusal grants no permission for the protected action",
    agent_decides: "the agent records a safe default for ordinary work; sensitive actions still wait for explicit approval",
} as const;
export type ForYouAction = keyof typeof FOR_YOU_ACTIONS;
export const FOR_YOU_ANSWER_HOLDS_MS = 30 * 24 * 3600000;
export const FOR_YOU_STATES = ["open", "answered", "applied", "resolved", "withdrawn"] as const;
export type ForYouState = (typeof FOR_YOU_STATES)[number];
export const FOR_YOU_LIMITS = { open: 3, perHour: 6, urgentExtra: 2 } as const;
export const FOR_YOU_CAP_EXEMPT: readonly ForYouReason[] = ["money", "blocked"];
const MAX = { question: 300, context: 200, option: 60, options: 4, minOptions: 2, answer: 2000, note: 300, why: 200, default: 200, checked: 10, details: 4000, wikiPages: 4 } as const;
export const FOR_YOU_DETAILS_MAX = MAX.details;
export const FOR_YOU_MAX_WIKI_PAGES = MAX.wikiPages;
const HOUR_MS = 3600000;
export const isYourCallOption = (option: string): boolean => option.toLowerCase().replace(/[^a-z]/g, "") === "yourcall";
export const FOR_YOU_OPTIONS_REQUIRED = `options: ${MAX.minOptions}–${MAX.options} short answers Owner can tap (≤${MAX.option} characters each); "Your call" is added by the page, don't send it.`;
export const YOUR_CALL = "Your call: make the best assumption, record it, and carry on.";
export function ensureForYouSchema(db: DB): void {
    db.exec(`CREATE TABLE IF NOT EXISTS for_you_questions (
    id INTEGER PRIMARY KEY,
    asker TEXT NOT NULL, machine TEXT NOT NULL, session_uuid TEXT,
    question TEXT NOT NULL, context TEXT, options_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0,1)),
    thread_id INTEGER, question_message_id INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','applied','resolved','withdrawn')),
    created_at INTEGER NOT NULL,
    answer TEXT, answer_option TEXT, answered_at INTEGER, answer_message_id INTEGER, assistant_message_id INTEGER,
    applied_at INTEGER, applied_by TEXT, applied_note TEXT,
    closed_at INTEGER, closed_by TEXT, close_note TEXT,
    revision INTEGER NOT NULL DEFAULT 1
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_for_you_open_dedupe ON for_you_questions(asker, fingerprint) WHERE state='open';
  CREATE INDEX IF NOT EXISTS idx_for_you_state ON for_you_questions(state, id);
  CREATE INDEX IF NOT EXISTS idx_for_you_asker ON for_you_questions(asker, created_at);

  CREATE TABLE IF NOT EXISTS for_you_askers (
    question_id INTEGER NOT NULL, asker TEXT NOT NULL, machine TEXT NOT NULL, session_uuid TEXT, created_at INTEGER NOT NULL,
    answer_message_id INTEGER, PRIMARY KEY (question_id, asker)
  );
  CREATE INDEX IF NOT EXISTS idx_for_you_askers_asker ON for_you_askers(asker);


  CREATE TABLE IF NOT EXISTS for_you_for_agents (
    question_id INTEGER NOT NULL, handle TEXT NOT NULL, linked_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (question_id, handle));
  CREATE INDEX IF NOT EXISTS idx_for_you_for_agents_handle ON for_you_for_agents(handle);

  CREATE TABLE IF NOT EXISTS for_you_routes (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, asker TEXT NOT NULL, machine TEXT NOT NULL,
    action TEXT NOT NULL, basis TEXT NOT NULL, question_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_for_you_routes_at ON for_you_routes(at);

  CREATE TABLE IF NOT EXISTS for_you_revision_keys (
    question_id INTEGER PRIMARY KEY REFERENCES for_you_questions(id) ON DELETE CASCADE,
    secret TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS for_you_actor_actions (
    id INTEGER PRIMARY KEY, question_id INTEGER NOT NULL, turn INTEGER NOT NULL, step TEXT NOT NULL,
    at INTEGER NOT NULL, actor_handle TEXT NOT NULL, actor_machine TEXT NOT NULL,
    actor_session TEXT NOT NULL, actor_harness TEXT NOT NULL, actor_kind TEXT NOT NULL,
    proven_json TEXT NOT NULL, claimed_json TEXT NOT NULL,
    expected_revision INTEGER NOT NULL, revision INTEGER NOT NULL);

  CREATE TABLE IF NOT EXISTS for_you_answer_file_denials (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, machine TEXT, handle TEXT, question_id INTEGER, position INTEGER, reason TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS for_you_answer_files (
    question_id INTEGER NOT NULL, position INTEGER NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, width INTEGER, height INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY (question_id, position));


  CREATE TABLE IF NOT EXISTS for_you_turns (
    question_id INTEGER NOT NULL, seq INTEGER NOT NULL, asked_at INTEGER NOT NULL, ask_message_id INTEGER NOT NULL,
    question TEXT NOT NULL, context TEXT, options_json TEXT NOT NULL DEFAULT '[]', reason TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0,
    why_you TEXT, if_unanswered TEXT, checked_wiki_json TEXT, attachments_json TEXT, details TEXT, wiki_pages_json TEXT,
    answer TEXT, answer_option TEXT, answered_at INTEGER, answer_message_id INTEGER, assistant_message_id INTEGER,
    applied_at INTEGER, applied_by TEXT, applied_note TEXT, defaulted_at INTEGER, default_note TEXT,
    closed_at INTEGER, closed_by TEXT, close_note TEXT,
    PRIMARY KEY (question_id, seq));

  CREATE TABLE IF NOT EXISTS for_you_turn_files (
    question_id INTEGER NOT NULL, seq INTEGER NOT NULL, position INTEGER NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, width INTEGER, height INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY (question_id, seq, position));`);
    const have = new Set((db.prepare("PRAGMA table_info(for_you_questions)").all() as Row[]).map(c => c.name));
    for (const [name, type] of [["why_you", "TEXT"], ["if_unanswered", "TEXT"], ["checked_wiki_json", "TEXT"], ["defaulted_at", "INTEGER"], ["default_note", "TEXT"], ["attachments_json", "TEXT"],
        ["request_for_agent", "TEXT"], ["theme", "TEXT"], ["resurface_at", "INTEGER"], ["turn", "INTEGER NOT NULL DEFAULT 0"], ["asked_at", "INTEGER"], ["ask_message_id", "INTEGER"]])
        if (!have.has(name))
            db.exec(`ALTER TABLE for_you_questions ADD COLUMN ${name} ${type}`);
    if (!have.has("project_id")) {
        db.transaction(() => db.exec(`ALTER TABLE for_you_questions ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
      CREATE TABLE IF NOT EXISTS for_you_legacy_askers AS SELECT * FROM for_you_askers WHERE 0;
      INSERT INTO for_you_legacy_askers SELECT * FROM for_you_askers;
      DELETE FROM for_you_askers;`))();
    }
    for (const table of ["for_you_questions", "for_you_turns"]) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
        if (!columns.some(c => c.name === "assistant_note_message_id"))
            db.exec(`ALTER TABLE ${table} ADD COLUMN assistant_note_message_id INTEGER`);
    }
    const turnHave = new Set((db.prepare("PRAGMA table_info(for_you_turns)").all() as Row[]).map(c => c.name));
    for (const name of ["details", "wiki_pages_json", "preflight_json", "answer_recipients_json"]) {
        if (!have.has(name))
            db.exec(`ALTER TABLE for_you_questions ADD COLUMN ${name} TEXT`);
        if (!turnHave.has(name))
            db.exec(`ALTER TABLE for_you_turns ADD COLUMN ${name} TEXT`);
    }
}
export function questionFingerprint(question: string): string {
    const normal = question.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/[\s?!.…]+$/, "").trim();
    return createHash("sha256").update(normal).digest("hex").slice(0, 32);
}
const oneLine = (value: unknown, max: number): string | null => {
    if (typeof value !== "string")
        return null;
    const text = value.replace(/\s+/g, " ").trim();
    return text && Array.from(text).length <= max ? text : null;
};
const longText = (value: unknown, max: number): string | null => {
    if (typeof value !== "string")
        return null;
    const text = value.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
    return text && !/[\x00-\x08\x0b-\x1f\x7f]/.test(text) && Array.from(text).length <= max ? text : null;
};
export function looseQuestion(question: string): string {
    return question.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
const STATUS_ALWAYS = /\b(fyi|f\.y\.i|for your information|just (letting you know|a heads[- ]up|so you know|an update)|heads[- ]up|no action (needed|required)|nothing (needed|to do) from you|status update|progress update)\b/i;
const STATUS_UNLESS_ASKED = /\b(out of (quota|usage|credits)|quota (is )?(exhausted|reached|used up|resets?)|(hit|reached|hitting) (the |my |a )?(usage |rate |quota )?limit|rate[- ]limited|waiting (on|for) (the |my )?(quota|usage|limit|reset)|i('ve| have) (finished|completed|shipped|merged|deployed|pushed)|(is|are|now) (done|finished|complete|merged|deployed|live)|all done|making progress|still working on)\b/i;
export function statusNotQuestion(text: string): boolean {
    return STATUS_ALWAYS.test(text) || (STATUS_UNLESS_ASKED.test(text) && !text.includes("?"));
}
export const FOR_YOU_MAX_ATTACHMENTS = 4;
export type AttachmentRef = {
    agent_file_id: number;
    position: number;
};
export type ForYouInput = ForYouPreflight & {
    question: string;
    context: string | null;
    options: string[];
    reason: ForYouReason;
    urgent: boolean;
    thread_id: number | null;
    why_you: string | null;
    if_unanswered: string | null;
    checked_wiki: string[];
    attachments: AttachmentRef[];
    details: string | null;
    wiki_pages: string[];
    for_agent?: string | null;
    theme?: string | null;
    resurface_at?: number | null;
};
export type ForYouInputErrors = {
    errors: string[];
    fields: ForYouFieldError[];
    preflight?: boolean;
    wiki_pages?: string[];
};
export function parseForYouInput(db: DB, b: Row): ForYouInput | ForYouInputErrors {
    const preflight = parsePreflight(b);
    const errors: ForYouFieldError[] = [];
    const err = (message: string, extra: Omit<ForYouFieldError, "field" | "message"> = {}) => errors.push({ field: fieldOf(message), message, ...extra });
    let theme: string | null | undefined, resurfaceAt: number | null = null;
    try {
        theme = b.theme === undefined ? undefined : forYouTheme(b.theme);
    }
    catch (e) {
        err((e as Error).message, typeof b.theme === "string" ? { max: 80, ...sizeOf(b.theme) } : {});
    }
    try {
        resurfaceAt = forYouResurfaceAt(b.resurface_at);
    }
    catch (e) {
        err((e as Error).message);
    }
    const question = oneLine(b.question, MAX.question);
    if (!question)
        err(`question: one line, 1–${MAX.question} characters.`, { min: 1, max: MAX.question, ...sizeOf(b.question) });
    const context = b.context === undefined || b.context === null || b.context === "" ? null : oneLine(b.context, MAX.context);
    if (b.context && !context)
        err(`context: one line, at most ${MAX.context} characters.`, { max: MAX.context, ...sizeOf(b.context) });
    const details = b.details === undefined || b.details === null || b.details === "" ? null : longText(b.details, MAX.details);
    if (b.details && !details)
        err(`details: plain text of at most ${MAX.details} characters (line breaks are fine).`, { max: MAX.details, ...sizeOf(b.details, false) });
    const wikiRaw = b.wiki_pages ?? [];
    let wikiPages: string[] = [], wikiOk = false;
    if (!Array.isArray(wikiRaw) || wikiRaw.length > MAX.wikiPages)
        err(`wiki_pages: up to ${MAX.wikiPages} wiki page paths for Owner to open from the card.`, { max: MAX.wikiPages, ...sizeOf(wikiRaw) });
    else {
        try {
            wikiPages = [...new Set(wikiRaw.map(p => pagePath(p)))];
            wikiOk = true;
        }
        catch {
            err(`wiki_pages: Markdown page paths such as Shared/Projects/Earmark.md.`);
        }
    }
    const raw = b.options ?? [];
    let options: string[] = [];
    if (!Array.isArray(raw) || raw.length > MAX.options)
        err(`options: up to ${MAX.options} short quick picks.`, { max: MAX.options, ...sizeOf(raw) });
    else {
        const parsed = raw.map(o => oneLine(o, MAX.option));
        options = (parsed.filter(Boolean) as string[]).filter(o => !isYourCallOption(o));
        if (parsed.some(o => !o) || new Set(options.map(o => o.toLowerCase())).size !== options.length)
            err(`options: distinct, each 1–${MAX.option} characters.`, { min: 1, max: MAX.option });
        else if (options.length < MAX.minOptions)
            err(FOR_YOU_OPTIONS_REQUIRED, { min: MAX.minOptions, max: MAX.options, got: options.length });
    }
    const reasonOk = FOR_YOU_REASONS.includes(b.reason);
    if (!reasonOk)
        err(`reason: one of ${FOR_YOU_REASONS.join(", ")}.`, { accepted: FOR_YOU_REASONS,
            requires: { field: "if_unanswered", expected: FOR_YOU_WAIT, when: FOR_YOU_SENSITIVE } });
    if (b.sensitive !== undefined && typeof b.sensitive !== "boolean")
        err("sensitive must be true or false.", { accepted: [true, false] });
    if (b.urgent !== undefined && typeof b.urgent !== "boolean")
        err("urgent must be true or false.", { accepted: [true, false] });
    let thread: number | null = null;
    if (b.thread_id !== undefined && b.thread_id !== null) {
        thread = Number(b.thread_id);
        if (!Number.isSafeInteger(thread) || thread < 1 || !db.prepare("SELECT 1 FROM ledger_messages WHERE id=?").get(thread))
            err("thread_id: an existing ledger message id.");
    }
    const why = oneLine(b.why_you, MAX.why);
    if (!why)
        err(`why_you: one line, 1–${MAX.why} characters, on why only Owner can answer this (e.g. "It spends their money").`, { min: 1, max: MAX.why, ...sizeOf(b.why_you) });
    const sensitive = reasonOk && sensitiveForYou(b);
    let fallback = oneLine(b.if_unanswered, MAX.default);
    if (!fallback)
        err(`if_unanswered: one line, 1–${MAX.default} characters, finishing "If you don't answer, I'll …"${sensitive ? ` For ${sensitiveLabel(b)} it must be "${FOR_YOU_WAIT}".` : ""}`, { min: 1, max: MAX.default, ...sizeOf(b.if_unanswered), ...(sensitive ? { expected: FOR_YOU_WAIT } : {}) });
    else {
        const waits = ["wait", "ill wait", "i will wait"].includes(fallback.toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim());
        if (waits)
            fallback = FOR_YOU_WAIT;
        if (sensitive && !waits)
            err(`if_unanswered: silence is never consent for ${sensitiveLabel(b)}. Send "${FOR_YOU_WAIT}" and keep working on what does not depend on the answer.`, { expected: FOR_YOU_WAIT });
    }
    const checkedRaw = b.checked_wiki ?? [];
    if (!Array.isArray(checkedRaw) || checkedRaw.length > MAX.checked || checkedRaw.some((p: unknown) => typeof p !== "string" || !p || p.length > 400))
        err(`checked_wiki: up to ${MAX.checked} wiki page paths you read.`, { max: MAX.checked, ...sizeOf(checkedRaw) });
    const attachRaw = b.attachments ?? [];
    if (!Array.isArray(attachRaw) || attachRaw.length > FOR_YOU_MAX_ATTACHMENTS || attachRaw.some((a: any) => !a || typeof a !== "object" || Object.keys(a).some(k => !["agent_file_id", "position"].includes(k)) ||
        !Number.isSafeInteger(a.agent_file_id) || a.agent_file_id < 1 || !Number.isSafeInteger(a.position ?? 0) || (a.position ?? 0) < 0))
        err(`attachments: up to ${FOR_YOU_MAX_ATTACHMENTS} of {agent_file_id, position}, files already sent to Owner with POST /agent-files.`, { max: FOR_YOU_MAX_ATTACHMENTS, ...sizeOf(attachRaw) });
    let forAgent: string | null = null;
    if (b.for_agent !== undefined && b.for_agent !== null && b.for_agent !== "") {
        if (typeof b.for_agent !== "string" || !db.prepare("SELECT 1 FROM ledger_agents WHERE handle=?").get(b.for_agent))
            err("for_agent: the handle of a registered agent this question is raised for.");
        else
            forAgent = b.for_agent;
    }
    const refused = (fields: ForYouFieldError[], pre?: true): ForYouInputErrors => ({ errors: fields.map(f => f.message), fields, ...(pre ? { preflight: true } : {}), ...(wikiOk && wikiPages.length ? { wiki_pages: wikiPages } : {}) });
    if ("errors" in preflight)
        return refused([...preflight.errors, ...errors], true);
    if (errors.length)
        return refused(errors);
    const attachments = [...new Map((attachRaw as Row[]).map(a => [`${a.agent_file_id}:${a.position ?? 0}`, { agent_file_id: a.agent_file_id as number, position: (a.position ?? 0) as number }])).values()];
    return { ...preflight, ...(b.sensitive === true ? { sensitive: true } : {}), question: question!, context, options, reason: b.reason, urgent: b.urgent === true, thread_id: thread, why_you: why!, if_unanswered: fallback!,
        checked_wiki: [...new Set(checkedRaw as string[])], attachments, details, wiki_pages: wikiPages, for_agent: forAgent, theme, resurface_at: resurfaceAt };
}
export async function unreadableWikiPages(store: KnowledgeStore | null, pages: string[]): Promise<string[]> {
    if (!pages.length)
        return [];
    if (!store)
        return pages;
    const opens = await Promise.all(pages.map(p => store.read(p).then(() => true, () => false)));
    return pages.filter((_, i) => !opens[i]);
}
const wikiPagesOf = (r: Row) => (JSON.parse(r.wiki_pages_json || "[]") as string[]).map(path => ({ path, read_url: KNOWLEDGE_PAGE + encodeURIComponent(path) }));
const STEP_BODY = `{"from":"<your-handle>","session":"<your-session-id>"`;
export const forYouApplyStep = (id: number, revision: number) => `When you have acted on it, mark it: POST ${BASE}/${id}/applied with ${STEP_BODY},"note":"<what you did>","expected_revision":${revision}}, ` +
    `then POST ${BASE}/${id}/resolved with ${STEP_BODY}}. If their answer needs no action, /resolved alone is fine.`;
export function forYouNextStep(r: Row): string | null {
    if (r.state === "answered")
        return forYouApplyStep(r.id, r.revision);
    if (r.state === "applied" && r.answered_at !== null && r.answered_at !== undefined)
        return `When it is finished, mark it: POST ${BASE}/${r.id}/resolved with ${STEP_BODY},"expected_revision":${r.revision}}.`;
    return null;
}
export function publicForYou(r: Row, also: Row[] = []) {
    const answered = r.answered_at !== null && r.answered_at !== undefined;
    return {
        theme: (r.theme ?? null) as string | null, resurface_at: r.resurface_at == null ? null : new Date(r.resurface_at).toISOString(),
        id: r.id, project_id: r.project_id ?? null, asker: { handle: r.asker, name: r.asker_name || r.asker, machine: r.machine },
        ...preflightOf(r), question: r.question, context: r.context, options: JSON.parse(r.options_json || "[]") as string[],
        reason: r.reason as ForYouReason, urgent: Boolean(r.urgent), thread_id: r.thread_id, question_message_id: r.question_message_id,
        why_you: (r.why_you ?? null) as string | null, if_unanswered: (r.if_unanswered ?? null) as string | null,
        waits_for_siteowner: sensitiveForYou(r),
        checked_wiki: JSON.parse(r.checked_wiki_json || "[]") as string[],
        details: (r.details ?? null) as string | null, wiki_pages: wikiPagesOf(r),
        for_agents: (r.for_agents_csv ? String(r.for_agents_csv).split(",") : []) as string[],
        also_asked_by: also.map(a => ({ handle: a.asker, name: a.asker_name || a.asker, machine: a.machine, at: new Date(a.created_at).toISOString() })),
        went_with_default: r.defaulted_at ? { at: new Date(r.defaulted_at).toISOString(), note: r.default_note as string } : null,
        state: r.state as ForYouState, created_at: new Date(r.created_at).toISOString(), revision: r.revision,
        next_step: forYouNextStep(r),
        turn: (r.turn ?? 0) as number, asked_at: new Date(r.asked_at ?? r.created_at).toISOString(), ask_message_id: (r.ask_message_id ?? r.question_message_id) as number,
        answer: answered ? { text: r.answer, option: r.answer_option, origin: "owner" as const, given_to: JSON.parse(r.answer_recipients_json ?? JSON.stringify([r.asker])) as string[], answered_at: new Date(r.answered_at).toISOString(),
            message_id: r.answer_message_id, assistant_message_id: r.assistant_message_id, assistant_note_message_id: r.assistant_note_message_id } : null,
        applied: r.applied_at ? { at: new Date(r.applied_at).toISOString(), by: r.applied_by, name: r.applied_name || r.applied_by, note: r.applied_note } : null,
        closed: r.closed_at ? { at: new Date(r.closed_at).toISOString(), by: r.closed_by, name: r.closed_name || r.closed_by, note: r.close_note } : null,
    };
}
const SELECT = `SELECT q.*, (SELECT group_concat(f.handle, ',') FROM (SELECT handle FROM for_you_for_agents WHERE question_id=q.id ORDER BY handle) f) for_agents_csv, a.display_name asker_name, ap.display_name applied_name, cl.display_name closed_name FROM for_you_questions q
  LEFT JOIN ledger_agents a ON a.handle=q.asker LEFT JOIN ledger_agents ap ON ap.handle=q.applied_by LEFT JOIN ledger_agents cl ON cl.handle=q.closed_by`;
const alsoAsked = (db: DB, id: number) => db.prepare(`SELECT f.*, a.display_name asker_name FROM for_you_askers f
  LEFT JOIN ledger_agents a ON a.handle=f.asker WHERE f.question_id=? ORDER BY f.created_at, f.rowid`).all(id) as Row[];
const ON_MACHINE = `(? IS NULL OR q.machine=? OR EXISTS (SELECT 1 FROM for_you_askers f WHERE f.question_id=q.id AND f.machine=?))`;
const AGENT_FILES = "/api/v1/ledger/agent-files";
function attachmentsFor(db: DB, r: Row, asker: string, full: boolean) {
    const refs = JSON.parse(r.attachments_json || "[]") as AttachmentRef[];
    if (!refs.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_file_parts'").get())
        return [];
    const get = db.prepare(`SELECT p.filename,p.mime_type,p.size,p.width,p.height,n.sender_handle FROM agent_file_parts p
    JOIN agent_file_notifications n ON n.id=p.notification_id WHERE p.notification_id=? AND p.position=?`);
    return refs.flatMap(a => {
        const p = get.get(a.agent_file_id, a.position) as Row | undefined;
        if (!p)
            return [];
        const kind = (/^image\//.test(p.mime_type) ? "image" : /^video\//.test(p.mime_type) ? "video" : "file") as "image" | "video" | "file";
        if (!full && p.sender_handle !== asker)
            return [{ agent_file_id: a.agent_file_id, position: a.position, sent_by: p.sender_handle as string, kind, size: p.size as number }];
        return [{ ...a, sent_by: p.sender_handle as string, name: p.filename as string, type: p.mime_type as string, size: p.size as number, width: p.width as number | null, height: p.height as number | null,
                kind, url: `${AGENT_FILES}/${a.agent_file_id}/files/${a.position}` }];
    });
}
function answerFilesFor(db: DB, id: number) {
    return (db.prepare("SELECT position,filename,mime_type,size,width,height FROM for_you_answer_files WHERE question_id=? ORDER BY position").all(id) as Row[]).map(p => ({
        position: p.position as number, name: p.filename as string, type: p.mime_type as string, size: p.size as number, width: p.width as number | null, height: p.height as number | null,
        kind: (/^image\//.test(p.mime_type) ? "image" : "video") as "image" | "video", url: `${BASE}/${id}/answer-files/${p.position}`
    }));
}
function threadFor(db: DB, id: number, asker: string, full: boolean) {
    const names = db.prepare("SELECT display_name FROM ledger_agents WHERE handle=?");
    const name = (h: string | null) => h ? ((names.get(h) as Row | undefined)?.display_name || h) : null;
    const files = db.prepare("SELECT position,filename,mime_type,size,width,height FROM for_you_turn_files WHERE question_id=? AND seq=? ORDER BY position");
    return (db.prepare("SELECT * FROM for_you_turns WHERE question_id=? ORDER BY seq").all(id) as Row[]).map(t => ({
        ...preflightOf(t), turn: t.seq as number, asked_at: new Date(t.asked_at).toISOString(), ask_message_id: t.ask_message_id as number,
        question: t.question as string, context: t.context as string | null, options: JSON.parse(t.options_json || "[]") as string[], reason: t.reason as ForYouReason,
        urgent: Boolean(t.urgent), why_you: (t.why_you ?? null) as string | null, if_unanswered: (t.if_unanswered ?? null) as string | null,
        checked_wiki: JSON.parse(t.checked_wiki_json || "[]") as string[], attachments: attachmentsFor(db, t, asker, full),
        details: (t.details ?? null) as string | null, wiki_pages: wikiPagesOf(t),
        answer: t.answered_at ? { text: t.answer as string, option: t.answer_option as string | null, origin: "owner" as const, given_to: JSON.parse(t.answer_recipients_json ?? JSON.stringify([asker])) as string[], answered_at: new Date(t.answered_at).toISOString(),
            message_id: t.answer_message_id as number, assistant_message_id: t.assistant_message_id as number | null, assistant_note_message_id: t.assistant_note_message_id as number | null,
            attachments: (files.all(id, t.seq) as Row[]).map(p => ({ position: p.position as number, name: p.filename as string, type: p.mime_type as string, size: p.size as number,
                width: p.width as number | null, height: p.height as number | null, kind: (/^image\//.test(p.mime_type) ? "image" : "video") as "image" | "video",
                url: `${BASE}/${id}/answer-files/${p.position}?turn=${t.seq}` })) } : null,
        went_with_default: t.defaulted_at ? { at: new Date(t.defaulted_at).toISOString(), note: t.default_note as string } : null,
        applied: t.applied_at ? { at: new Date(t.applied_at).toISOString(), by: t.applied_by as string, name: name(t.applied_by), note: t.applied_note as string | null } : null,
        closed: t.closed_at ? { at: new Date(t.closed_at).toISOString(), by: t.closed_by as string, name: name(t.closed_by), note: t.close_note as string | null } : null,
    }));
}
const decorate = (db: DB, row: Row, also: Row[], full = false) => {
    const q = publicForYou(row, also);
    return { ...q, attachments: attachmentsFor(db, row, row.asker, full), answer: q.answer ? { ...q.answer, attachments: answerFilesFor(db, row.id) } : null,
        thread: row.turn ? threadFor(db, row.id, row.asker, full) : [] };
};
export function joinedTurnView<Q extends ReturnType<typeof decorate>>(q: Q): Q {
    const t = q.thread[0];
    if (!q.turn || !t)
        return q;
    return { ...q, theme: null, resurface_at: null, evidence: t.evidence, authority: t.authority, default: t.default, ask: t.ask, boundary: t.boundary, question: t.question, context: t.context, options: t.options, reason: t.reason, urgent: t.urgent, why_you: t.why_you,
        if_unanswered: t.if_unanswered, waits_for_siteowner: sensitiveForYou(t), checked_wiki: t.checked_wiki, attachments: t.attachments ?? [],
        details: t.details ?? null, wiki_pages: t.wiki_pages ?? [], answer: t.answer, went_with_default: t.went_with_default, applied: t.applied, closed: t.closed,
        state: (t.closed ? "resolved" : t.applied ? "applied" : t.answer ? "answered" : q.state) as ForYouState,
        turn: 0, asked_at: t.asked_at, ask_message_id: t.ask_message_id, thread: [] };
}
export function getForYou(db: DB, id: number, full = false) {
    const row = db.prepare(`${SELECT} WHERE q.id=?`).get(id) as Row | undefined;
    return row ? decorate(db, row, alsoAsked(db, id), full) : null;
}
export function listForYou(db: DB, filter: {
    query?: string;
    before?: number;
    states?: ForYouState[];
    asker?: string | null;
    machine?: string | null;
    limit?: number;
    full?: boolean;
} = {}) {
    const states = filter.states?.length ? filter.states : [...FOR_YOU_STATES];
    const m = filter.machine ?? null;
    const match = (alias: "q" | "t") => `(instr(lower(${alias}.question),lower(?)) OR
    (${alias}.answered_at IS NOT NULL AND instr(lower(${alias}.answer),lower(?))))`;
    const term = filter.query;
    const search = term ? `AND (((? IS NULL OR q.machine=? OR q.turn=0) AND ${match("q")})
    OR EXISTS (SELECT 1 FROM for_you_turns t WHERE t.question_id=q.id
      AND (? IS NULL OR q.machine=? OR t.seq=0) AND ${match("t")}))` : "";
    const rows = db.prepare(`${SELECT} WHERE q.state IN (${states.map(() => "?").join(",")}) AND (? IS NULL OR q.asker=?) AND ${ON_MACHINE}
    AND q.id < ? ${search}
    ORDER BY q.id DESC LIMIT ?`).all(...states, filter.asker ?? null, filter.asker ?? null, m, m, m, filter.before ?? Number.MAX_SAFE_INTEGER, ...(term ? [m, m, term, term, m, m, term, term] : []), Math.min(Math.max(filter.limit ?? 50, 1), 200)) as Row[];
    return rows.map(r => decorate(db, r, alsoAsked(db, r.id), filter.full === true));
}
export function forYouCitations(db: DB, said: string | null): Array<{
    id: number;
    state: ForYouState | null;
}> {
    const ids = [...new Set([...(said ?? "").matchAll(/for\s*you\s*#\s*(\d+)/gi)].map(m => Number(m[1])))];
    if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return ids.map(id => ({ id, state: null }));
    return ids.map(id => ({ id, state: ((db.prepare("SELECT state FROM for_you_questions WHERE id=?").get(id) as Row | undefined)?.state ?? null) as ForYouState | null }));
}
export function openForYouFor(db: DB, agent: {
    handle: string;
    said: string | null;
}): number[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return [];
    const cited = forYouCitations(db, agent.said);
    if (cited.length)
        return cited.filter(c => c.state === "open").map(c => c.id);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_for_agents'").get())
        return [];
    return (db.prepare(`SELECT q.id FROM for_you_for_agents f JOIN for_you_questions q ON q.id=f.question_id
    WHERE f.handle=? AND q.state='open' ORDER BY q.id`).all(agent.handle) as Array<{
        id: number;
    }>).map(r => r.id);
}
export function urgentOpenForYou(db: DB): Array<{
    id: number;
    name: string;
    reason: string;
}> {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return [];
    return (db.prepare(`${SELECT} WHERE q.state='open' AND q.urgent=1 ORDER BY q.id`).all() as Row[])
        .map(r => ({ id: r.id, name: r.asker_name || r.asker, reason: r.reason }));
}
export const FOR_YOU_APPLY_WITHIN_MS = 4 * HOUR_MS;
export type UnappliedForYou = {
    id: number;
    asker: string;
    name: string;
    reason: ForYouReason;
    turn: number;
    answeredAt: number;
};
export function unappliedForYou(db: DB, now = Date.now(), olderThanMs = 0, machines: readonly string[] | null = null): UnappliedForYou[] {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_questions'").get())
        return [];
    return (db.prepare(`SELECT q.id,q.asker,q.reason,q.turn,q.answered_at,a.display_name asker_name FROM for_you_questions q
    LEFT JOIN ledger_agents a ON a.handle=q.asker WHERE q.state='answered' AND q.answered_at IS NOT NULL AND q.answered_at<=?
    AND (? IS NULL OR q.machine COLLATE NOCASE IN (SELECT value FROM json_each(?)))
    ORDER BY q.answered_at, q.id`).all(now - olderThanMs, machines && JSON.stringify(machines), machines && JSON.stringify(machines)) as Row[])
        .map(r => ({ id: r.id, asker: r.asker, name: r.asker_name || r.asker, reason: r.reason, turn: r.turn ?? 0, answeredAt: r.answered_at }));
}
const percentile = (sorted: number[], p: number): number | null => sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;
export function forYouLoopHealth(db: DB, since: number, now = Date.now(), machines: readonly string[] | null = null) {
    const deviceScope = machines && JSON.stringify(machines);
    ensureForYouSchema(db);
    const turns = [
        ...(db.prepare(`SELECT id question_id, turn, state, answered_at, applied_at, defaulted_at, closed_at, 1 current FROM for_you_questions
      WHERE answered_at IS NOT NULL AND answered_at>=?
      AND (? IS NULL OR machine COLLATE NOCASE IN (SELECT value FROM json_each(?)))`).all(since, deviceScope, deviceScope) as Row[]),
        ...(db.prepare(`SELECT question_id, seq turn, NULL state, answered_at, applied_at, defaulted_at, closed_at, 0 current FROM for_you_turns
      WHERE answered_at IS NOT NULL AND answered_at>=?
      AND (? IS NULL OR question_id IN (SELECT id FROM for_you_questions WHERE machine COLLATE NOCASE IN (SELECT value FROM json_each(?))))`).all(since, deviceScope, deviceScope) as Row[]),
    ];
    let defaulted = 0, superseded = 0, waiting = 0, decided = 0, onTime = 0;
    const lags: number[] = [], resolveLags: number[] = [];
    for (const t of turns) {
        const appliedAfter = t.applied_at !== null && t.applied_at >= t.answered_at ? t.applied_at as number : null;
        const resolvedAt = t.closed_at !== null && (t.current ? t.state === "resolved" : true) ? t.closed_at as number : null;
        if (appliedAfter !== null && resolvedAt !== null)
            resolveLags.push(resolvedAt - appliedAfter);
        if (t.defaulted_at !== null && t.defaulted_at <= t.answered_at) {
            defaulted++;
            continue;
        }
        const stop = appliedAfter ?? resolvedAt;
        if (stop !== null) {
            lags.push(stop - t.answered_at);
            decided++;
            if (stop - t.answered_at <= FOR_YOU_APPLY_WITHIN_MS)
                onTime++;
            continue;
        }
        if (!t.current) {
            superseded++;
            continue;
        }
        waiting++;
        if (now - t.answered_at > FOR_YOU_APPLY_WITHIN_MS)
            decided++;
        lags.push(Math.max(0, now - t.answered_at));
    }
    lags.sort((a, b) => a - b);
    resolveLags.sort((a, b) => a - b);
    const unapplied = unappliedForYou(db, now, 0, machines);
    const appliedOpen = db.prepare(`SELECT id, applied_at FROM for_you_questions WHERE state='applied' AND answered_at IS NOT NULL AND applied_at>=answered_at
    AND (? IS NULL OR machine COLLATE NOCASE IN (SELECT value FROM json_each(?))) ORDER BY applied_at`).all(deviceScope, deviceScope) as Row[];
    return {
        since: new Date(since).toISOString(), at: new Date(now).toISOString(), apply_within_ms: FOR_YOU_APPLY_WITHIN_MS,
        answered: turns.length, measured: lags.length, defaulted, superseded, waiting,
        answered_to_applied: {
            median_ms: percentile(lags, 0.5), p90_ms: percentile(lags, 0.9),
            within_limit_share: decided ? Math.round((onTime / decided) * 1000) / 1000 : null,
        },
        unapplied_now: {
            count: unapplied.length,
            past_limit: unapplied.filter(u => now - u.answeredAt > FOR_YOU_APPLY_WITHIN_MS).length,
            oldest_age_ms: unapplied.length ? now - unapplied[0].answeredAt : null,
            cards: unapplied.map(u => ({ id: u.id, asker: u.asker, name: u.name, reason: u.reason, turn: u.turn, sensitive: sensitiveForYou((db.prepare("SELECT reason,preflight_json FROM for_you_questions WHERE id=?").get(u.id) as Row | undefined) ?? u),
                answered_at: new Date(u.answeredAt).toISOString(), age_ms: now - u.answeredAt })),
        },
        applied_to_resolved: {
            median_ms: percentile(resolveLags, 0.5), p90_ms: percentile(resolveLags, 0.9),
            applied_now: appliedOpen.length, oldest_applied_age_ms: appliedOpen.length ? now - appliedOpen[0].applied_at : null,
        },
    };
}
function residentProfile(db: DB): {
    handle: string;
    machine: string;
    session_uuid: string | null;
} | null {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_profile'").get())
        return null;
    const p = db.prepare("SELECT handle,machine,session_uuid FROM resident_profile WHERE id='resident'").get() as Row | undefined;
    return p && db.prepare("SELECT 1 FROM ledger_agents WHERE handle=?").get(p.handle) ? p as never : null;
}
function insertMessage(db: DB, from: string, to: string, kind: string, body: string, replyTo: number | null, priority: "normal" | "attention" = "attention"): number {
    const id = Number(db.prepare(`INSERT INTO ledger_messages(from_handle,to_addr,kind,reply_to,body,topic,priority)
    VALUES (?,?,?,?,?,'message',?)`).run(from, to, kind, replyTo, body, priority).lastInsertRowid);
    recordMessage(db, id, []);
    return id;
}
export type StoredAnswerFile = {
    filename: string;
    mime: string;
    size: number;
    sha256: string;
    path: string;
    width: number | null;
    height: number | null;
};
export class ForYouError extends Error {
    constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503, message: string, readonly existing?: unknown) { super(message); }
}
class ForYouBoundaryError extends ForYouError {
}
export type ForYouRecord = ReturnType<typeof publicForYou>;
const raisedListeners = new Set<(q: ForYouRecord) => void>();
export function onForYouRaised(listener: (q: ForYouRecord) => void): () => void {
    raisedListeners.add(listener);
    return () => { raisedListeners.delete(listener); };
}
function forYouProject(db: DB, asker: string): number | null {
    return (db.prepare(`SELECT ${agentProjectIdSql("a")} project_id FROM ledger_agents a WHERE a.handle=?`).get(asker) as Row | undefined)?.project_id ?? null;
}
function requestFingerprint(input: Partial<ForYouInput>, project: number | null): string {
    return createHash("sha256").update(JSON.stringify([project, sensitiveForYou(input) ? (input.question ?? "").replace(/\s+/g, " ").trim() : questionFingerprint(input.question ?? ""), input.context ?? null,
        input.options ?? [], input.reason, input.thread_id ?? null, input.details ?? null, input.attachments ?? [], input.wiki_pages ?? [],
        input.boundary ?? null, input.sensitive === true, input.ask ?? null, input.authority ?? null, input.default ?? null,
        input.evidence ?? [], input.for_agent ?? null, input.if_unanswered ?? null])).digest("hex");
}
function storedRequest(row: Row): Partial<ForYouInput> {
    return { ...row, ...preflightOf(row), options: JSON.parse(row.options_json ?? "[]"),
        for_agent: row.request_for_agent ?? null, attachments: JSON.parse(row.attachments_json ?? "[]"), wiki_pages: JSON.parse(row.wiki_pages_json ?? "[]") };
}
export type ForYouMatch = {
    id: number;
    merged: boolean;
    action: "duplicate" | "already_answered";
    basis: "own_open" | "same_text" | "answered";
};
export function existingForYou(db: DB, asker: string, input: Pick<ForYouInput, "question" | "reason"> & Partial<ForYouInput>, now = Date.now()): ForYouMatch | null {
    ensureForYouSchema(db);
    const project = forYouProject(db, asker), fingerprint = requestFingerprint(input, project);
    const same = db.prepare("SELECT id FROM for_you_questions WHERE asker=? AND fingerprint=? AND project_id IS ? AND state='open'").get(asker, fingerprint, project) as Row | undefined;
    if (same)
        return { id: same.id, merged: false, action: "duplicate", basis: "own_open" };
    if (sensitiveForYou(input) || project === null)
        return null;
    const open = db.prepare("SELECT * FROM for_you_questions WHERE state='open' AND asker<>? AND turn=0 AND project_id=? AND fingerprint=? ORDER BY id").all(asker, project, fingerprint) as Row[];
    const text = open.find(r => !sensitiveForYou(r));
    if (text)
        return { id: text.id, merged: true, action: "duplicate", basis: "same_text" };
    const answered = (db.prepare(`SELECT * FROM for_you_questions WHERE answered_at IS NOT NULL AND answered_at>?
    AND project_id=? AND fingerprint=? AND state IN ('answered','applied','resolved') AND turn=0 ORDER BY answered_at DESC`).all(now - FOR_YOU_ANSWER_HOLDS_MS, project, fingerprint) as Row[])
        .find(r => !sensitiveForYou(r));
    return answered ? { id: answered.id, merged: answered.asker !== asker, action: "already_answered", basis: "answered" } : null;
}
export function recordForYouRoute(db: DB, r: {
    asker: string;
    machine: string;
    action: ForYouAction;
    basis: string;
    question_id?: number | null;
}, now = Date.now()): void {
    ensureForYouSchema(db);
    db.prepare("INSERT INTO for_you_routes(at,asker,machine,action,basis,question_id) VALUES (?,?,?,?,?,?)")
        .run(now, r.asker, r.machine, r.action, r.basis, r.question_id ?? null);
}
export function forYouRouteCounts(db: DB, since: number, machine: string | null = null) {
    ensureForYouSchema(db);
    const rows = db.prepare("SELECT action,basis,COUNT(*) n FROM for_you_routes WHERE at>=? AND (? IS NULL OR machine=?) GROUP BY action,basis")
        .all(since, machine, machine) as Row[];
    const by_action: Record<string, number> = Object.fromEntries(Object.keys(FOR_YOU_ACTIONS).map(k => [k, 0]));
    const by_basis: Record<string, number> = {};
    for (const r of rows) {
        by_action[r.action] = (by_action[r.action] ?? 0) + r.n;
        by_basis[`${r.action}:${r.basis}`] = r.n;
    }
    return { since: new Date(since).toISOString(), total: rows.reduce((n, r) => n + r.n, 0), by_action, by_basis, actions: FOR_YOU_ACTIONS };
}
function checkAskLimits(db: DB, handle: string, input: Pick<ForYouInput, "attachments" | "urgent" | "reason">, now: number): void {
    const open = (db.prepare("SELECT COUNT(*) n FROM for_you_questions WHERE asker=? AND state='open'").get(handle) as Row).n;
    const roomy = input.urgent === true && FOR_YOU_CAP_EXEMPT.includes(input.reason);
    const cap = FOR_YOU_LIMITS.open + (roomy ? FOR_YOU_LIMITS.urgentExtra : 0);
    if (open >= cap) {
        console.error(`earmark: for-you: @${handle} refused at ${open} open (cap ${cap}${roomy ? `, urgent ${input.reason}` : ""})`);
        throw new ForYouError(429, `You already have ${open} open questions for Owner. Close one that resolved itself, or wait for an answer.`);
    }
    if (roomy && open >= FOR_YOU_LIMITS.open)
        console.error(`earmark: for-you: @${handle} urgent ${input.reason} card past the open cap (${open} open, cap ${cap})`);
    const since = now - HOUR_MS;
    const recent = (db.prepare(`SELECT (SELECT COUNT(*) FROM for_you_questions WHERE asker=? AND created_at>?)
    + (SELECT COUNT(*) FROM for_you_questions WHERE asker=? AND turn>0 AND asked_at>?)
    + (SELECT COUNT(*) FROM for_you_turns t JOIN for_you_questions q ON q.id=t.question_id WHERE q.asker=? AND t.seq>0 AND t.asked_at>?) n`)
        .get(handle, since, handle, since, handle, since) as Row).n;
    if (recent >= FOR_YOU_LIMITS.perHour)
        throw new ForYouError(429, `You raised ${recent} questions for Owner in the last hour. For money, publication, credentials, deletion, disclosure, or anything sensitive, wait for explicit approval; a limit grants no permission. For other work, record a safe assumption and carry on.`);
    for (const a of input.attachments ?? []) {
        const ok = db.prepare("SELECT 1 FROM agent_file_parts p JOIN agent_file_notifications n ON n.id=p.notification_id WHERE n.id=? AND p.position=?")
            .get(a.agent_file_id, a.position);
        if (!ok)
            throw new ForYouError(400, `attachments: file ${a.agent_file_id}/${a.position} is not a file sent to Owner. Send it with POST /api/v1/ledger/agent-files (delivery_channel "earmark") first; any agent's sent file works.`);
    }
}
export function raiseForYou(db: DB, agent: {
    handle: string;
    machine: string;
    session_uuid: string | null;
}, input: ForYouInput, now = Date.now()) {
    ensureForYouSchema(db);
    const link = (id: number) => {
        if (input.for_agent)
            db.prepare("INSERT OR IGNORE INTO for_you_for_agents(question_id,handle,linked_by,created_at) VALUES (?,?,?,?)")
                .run(id, input.for_agent, agent.handle, now);
    };
    const result = db.transaction(() => {
        const project = forYouProject(db, agent.handle);
        const fingerprint = requestFingerprint(input, project);
        const existing = existingForYou(db, agent.handle, input, now);
        if (existing && input.boundary && sensitiveForYou(input)) {
            const prior = getForYou(db, existing.id)!;
            if (!sensitiveForYou(prior) || prior.reason !== input.reason || prior.boundary && prior.boundary !== input.boundary)
                throw new ForYouBoundaryError(409, "The matching open card records a different decision boundary. Wait for explicit approval; close or distinguish that question before raising the protected decision.", prior);
        }
        if (existing)
            link(existing.id);
        if (existing && !existing.merged)
            return { created: false, merged: false, match: existing, question: getForYou(db, existing.id)! };
        if (existing?.action === "already_answered") {
            const q = db.prepare("SELECT question_message_id,asker FROM for_you_questions WHERE id=?").get(existing.id) as Row;
            const fresh = db.prepare("INSERT OR IGNORE INTO for_you_askers(question_id,asker,machine,session_uuid,created_at) VALUES (?,?,?,?,?)")
                .run(existing.id, agent.handle, agent.machine, agent.session_uuid, now).changes;
            if (fresh) {
                const mid = insertMessage(db, "earmark", agent.handle, "answer", `Owner already answered this as For you #${existing.id}, for @${q.asker}. Read their answer: GET ${BASE}/${existing.id} (answer.origin "owner" means it is theirs).`, q.question_message_id);
                db.prepare("UPDATE for_you_askers SET answer_message_id=? WHERE question_id=? AND asker=?").run(mid, existing.id, agent.handle);
                db.prepare("UPDATE for_you_questions SET revision=revision+1 WHERE id=?").run(existing.id);
            }
            return { created: false, merged: true, match: existing, question: getForYou(db, existing.id)! };
        }
        if (existing) {
            db.prepare("INSERT OR IGNORE INTO for_you_askers(question_id,asker,machine,session_uuid,created_at) VALUES (?,?,?,?,?)")
                .run(existing.id, agent.handle, agent.machine, agent.session_uuid, now);
            db.prepare("UPDATE for_you_questions SET revision=revision+1 WHERE id=?").run(existing.id);
            return { created: false, merged: true, match: existing, question: getForYou(db, existing.id)! };
        }
        checkAskLimits(db, agent.handle, input, now);
        const id = (db.prepare("SELECT COALESCE(MAX(id),0)+1 n FROM for_you_questions").get() as Row).n as number;
        const body = `For you #${id} (${input.reason.replace("_", " ")}${input.urgent ? ", urgent" : ""}) is waiting for Owner.` +
            `${input.thread_id ? ` Thread: #${input.thread_id}.` : ""} Read it: GET ${BASE}/${id}`;
        const messageId = insertMessage(db, agent.handle, "human", "question", body, null);
        db.prepare(`INSERT INTO for_you_questions(id,asker,machine,session_uuid,question,context,options_json,reason,urgent,thread_id,question_message_id,fingerprint,created_at,
      why_you,if_unanswered,checked_wiki_json,attachments_json,details,wiki_pages_json,preflight_json,theme,resurface_at,project_id,request_for_agent)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, agent.handle, agent.machine, agent.session_uuid, input.question, input.context, JSON.stringify(input.options), input.reason, input.urgent ? 1 : 0, input.thread_id, messageId, fingerprint, now, input.why_you ?? null, input.if_unanswered ?? null, JSON.stringify(input.checked_wiki ?? []), JSON.stringify(input.attachments ?? []), input.details ?? null, JSON.stringify(input.wiki_pages ?? []), JSON.stringify(preflightFields(input)), input.theme === undefined ? pinnedForYouTheme(db, agent.handle) : input.theme, input.resurface_at ?? null, project, input.for_agent ?? null);
        link(id);
        return { created: true, merged: false, match: null, question: getForYou(db, id)! };
    })();
    if (result.created)
        for (const listener of raisedListeners) {
            try {
                listener(result.question);
            }
            catch { }
        }
    return result;
}
export function followUpForYou(db: DB, agent: {
    handle: string;
    machine: string;
}, id: number, input: ForYouInput, now = Date.now()) {
    ensureForYouSchema(db);
    const result = db.transaction(() => {
        const row = db.prepare("SELECT * FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
        if (!row)
            throw new ForYouError(404, "No such question.");
        if (row.asker !== agent.handle) {
            const plusOne = db.prepare("SELECT 1 FROM for_you_askers WHERE question_id=? AND asker=?").get(id, agent.handle);
            throw new ForYouError(plusOne ? 403 : 404, plusOne ? `Only @${row.asker}, who asked it, follows up on this card. Raise your own question if you need one.` : "No such question.");
        }
        if (row.state === "withdrawn")
            throw new ForYouError(409, "You withdrew this card. Raise a new question instead.", getForYou(db, id));
        if (row.answered_at === null || row.answered_at === undefined)
            throw new ForYouError(409, "Owner has not answered this card yet. Correct its question or context with POST /:id/update, wait for their answer, or close it and ask again.", getForYou(db, id));
        const project = forYouProject(db, agent.handle);
        const fingerprint = requestFingerprint(input, project);
        const twin = db.prepare("SELECT id FROM for_you_questions WHERE asker=? AND fingerprint=? AND state='open' AND id<>?").get(agent.handle, fingerprint, id) as Row | undefined;
        if (twin)
            throw new ForYouError(409, `You already have this question open as For you #${twin.id}.`, getForYou(db, twin.id));
        checkAskLimits(db, agent.handle, input, now);
        const seq = (row.turn ?? 0) as number;
        db.prepare(`INSERT INTO for_you_turns(question_id,seq,asked_at,ask_message_id,question,context,options_json,reason,urgent,why_you,if_unanswered,checked_wiki_json,attachments_json,details,wiki_pages_json,
      answer,answer_option,answered_at,answer_message_id,assistant_message_id,applied_at,applied_by,applied_note,defaulted_at,default_note,closed_at,closed_by,close_note,preflight_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, seq, row.asked_at ?? row.created_at, row.ask_message_id ?? row.question_message_id, row.question, row.context, row.options_json, row.reason, row.urgent, row.why_you ?? null, row.if_unanswered ?? null, row.checked_wiki_json ?? null, row.attachments_json ?? null, row.details ?? null, row.wiki_pages_json ?? null, row.answer, row.answer_option, row.answered_at, row.answer_message_id, row.assistant_message_id, row.applied_at, row.applied_by, row.applied_note, row.defaulted_at ?? null, row.default_note ?? null, row.closed_at, row.closed_by, row.close_note, row.preflight_json ?? null);
        db.prepare("UPDATE for_you_turns SET assistant_note_message_id=?,answer_recipients_json=? WHERE question_id=? AND seq=?").run(row.assistant_note_message_id, row.answer_recipients_json, id, seq);
        db.prepare(`INSERT INTO for_you_turn_files(question_id,seq,position,filename,mime_type,size,sha256,path,width,height,created_at)
      SELECT question_id,?,position,filename,mime_type,size,sha256,path,width,height,created_at FROM for_you_answer_files WHERE question_id=?`).run(seq, id);
        db.prepare("DELETE FROM for_you_answer_files WHERE question_id=?").run(id);
        const askId = insertMessage(db, agent.handle, "human", "question", `For you #${id} has a follow-up (${input.reason.replace("_", " ")}${input.urgent ? ", urgent" : ""}) waiting for Owner. Read it: GET ${BASE}/${id}`, row.question_message_id);
        db.prepare(`UPDATE for_you_questions SET question=?,context=?,options_json=?,reason=?,urgent=?,why_you=?,if_unanswered=?,checked_wiki_json=?,attachments_json=?,details=?,wiki_pages_json=?,preflight_json=?,fingerprint=?,theme=?,resurface_at=?,project_id=?,request_for_agent=?,answer_recipients_json=NULL,
      state='open',answer=NULL,answer_option=NULL,answered_at=NULL,answer_message_id=NULL,assistant_message_id=NULL,assistant_note_message_id=NULL,applied_at=NULL,applied_by=NULL,applied_note=NULL,
      defaulted_at=NULL,default_note=NULL,closed_at=NULL,closed_by=NULL,close_note=NULL,turn=?,asked_at=?,ask_message_id=?,revision=revision+1 WHERE id=?`)
            .run(input.question, input.context, JSON.stringify(input.options), input.reason, input.urgent ? 1 : 0, input.why_you, input.if_unanswered, JSON.stringify(input.checked_wiki ?? []), JSON.stringify(input.attachments ?? []), input.details ?? null, JSON.stringify(input.wiki_pages ?? []), JSON.stringify(preflightFields(input)), fingerprint, input.theme === undefined ? row.theme ?? null : input.theme, input.resurface_at ?? null, project, input.for_agent ?? null, seq + 1, now, askId, id);
        if (input.for_agent)
            db.prepare("INSERT OR IGNORE INTO for_you_for_agents(question_id,handle,linked_by,created_at) VALUES (?,?,?,?)").run(id, input.for_agent, agent.handle, now);
        return getForYou(db, id)!;
    })();
    for (const listener of raisedListeners) {
        try {
            listener(result);
        }
        catch { }
    }
    return result;
}
export function updateOpenForYou(db: DB, agent: {
    handle: string;
    resident?: boolean;
}, id: number, edit: {
    question?: unknown;
    context?: unknown;
    theme?: unknown;
    resurface_at?: unknown;
}, now = Date.now()) {
    ensureForYouSchema(db);
    return db.transaction(() => {
        const row = db.prepare("SELECT * FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
        if (!row)
            throw new ForYouError(404, "No such question.");
        if (row.asker !== agent.handle && !agent.resident) {
            const plusOne = db.prepare("SELECT 1 FROM for_you_askers WHERE question_id=? AND asker=?").get(id, agent.handle);
            throw new ForYouError(plusOne ? 403 : 404, plusOne ? `Only @${row.asker}, who asked it, corrects this card.` : "No such question.");
        }
        const wording = edit.question !== undefined || edit.context !== undefined;
        const metadata = edit.theme !== undefined || edit.resurface_at !== undefined;
        if (row.asker !== agent.handle && wording)
            throw new ForYouError(403, "Only the asker corrects the question and context.");
        let theme = row.theme ?? null, resurfaceAt = row.resurface_at ?? null;
        try {
            if (edit.theme !== undefined)
                theme = forYouTheme(edit.theme);
            if (edit.resurface_at !== undefined)
                resurfaceAt = forYouResurfaceAt(edit.resurface_at);
        }
        catch (e) {
            throw new ForYouError(400, (e as Error).message);
        }
        if (metadata && !wording) {
            if (["resolved", "withdrawn"].includes(row.state))
                throw new ForYouError(409, "This card is closed.");
            if (theme !== row.theme || resurfaceAt !== row.resurface_at)
                db.prepare("UPDATE for_you_questions SET theme=?,resurface_at=? WHERE id=?").run(theme, resurfaceAt, id);
            return getForYou(db, id)!;
        }
        if (row.state !== "open" || (row.answered_at !== null && row.answered_at !== undefined))
            throw new ForYouError(409, row.state === "withdrawn" ? "You withdrew this card. Raise a new question instead."
                : "Owner already answered this card; their answer stays as it is. Send a follow-up instead.", getForYou(db, id));
        if (edit.question === undefined && edit.context === undefined)
            throw new ForYouError(400, "Send question, context, theme and/or resurface_at.");
        let question = row.question as string, context = row.context as string | null;
        if (edit.question !== undefined) {
            const q = oneLine(edit.question, MAX.question);
            if (!q)
                throw new ForYouError(400, `question: one line, 1–${MAX.question} characters.`);
            question = q;
        }
        if (edit.context !== undefined) {
            const c = edit.context === null || edit.context === "" ? null : oneLine(edit.context, MAX.context);
            if (edit.context && !c)
                throw new ForYouError(400, `context: one line, at most ${MAX.context} characters.`);
            context = c;
        }
        if (question === row.question && context === row.context && theme === row.theme && resurfaceAt === row.resurface_at)
            return getForYou(db, id)!;
        const fingerprint = requestFingerprint({ ...storedRequest(row), question, context }, row.project_id ?? null);
        if ((question !== row.question || context !== row.context) && db.prepare("SELECT 1 FROM for_you_askers WHERE question_id=?").get(id))
            throw new ForYouError(409, "Other agents joined this exact request. Close it and raise the changed request separately.");
        const twin = db.prepare("SELECT id FROM for_you_questions WHERE asker=? AND fingerprint=? AND state='open' AND id<>?").get(agent.handle, fingerprint, id) as Row | undefined;
        if (twin)
            throw new ForYouError(409, `You already have this question open as For you #${twin.id}.`, getForYou(db, twin.id));
        db.prepare("UPDATE for_you_questions SET question=?,context=?,fingerprint=?,theme=?,resurface_at=?,revision=revision+? WHERE id=?").run(question, context, fingerprint, theme, resurfaceAt, question !== row.question || context !== row.context ? 1 : 0, id);
        return getForYou(db, id)!;
    })();
}
function answerChecks(db: DB, id: number, answer: {
    option?: unknown;
    text?: unknown;
    expected_revision?: unknown;
}) {
    const row = db.prepare("SELECT * FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
    if (!row)
        throw new ForYouError(404, "No such question.");
    if (answer.expected_revision !== undefined && answer.expected_revision !== row.revision)
        throw new ForYouError(409, "This question changed. Refresh and try again.", getForYou(db, id));
    if (row.state === "withdrawn")
        throw new ForYouError(409, `The agent closed this one${row.close_note ? `: ${row.close_note}` : "."}`, getForYou(db, id));
    const defaulted = row.state === "applied" && row.defaulted_at && (row.answered_at === null || row.answered_at === undefined);
    if (row.state !== "open" && !defaulted)
        throw new ForYouError(409, "Already answered.", getForYou(db, id));
    const options = JSON.parse(row.options_json) as string[];
    let option: string | null = null;
    if (answer.option !== undefined && answer.option !== null) {
        if (answer.option === "your_call")
            option = "your_call";
        else if (typeof answer.option !== "string" || !options.includes(answer.option))
            throw new ForYouError(400, "Pick one of the offered options.");
        else
            option = answer.option;
    }
    if (answer.text !== undefined && answer.text !== null && typeof answer.text !== "string")
        throw new ForYouError(400, "Answer text must be text.");
    const text = typeof answer.text === "string" ? answer.text.trim() : "";
    if (Array.from(text).length > MAX.answer)
        throw new ForYouError(400, `Keep the answer under ${MAX.answer} characters.`);
    return { row, option, text: redactAnswerText(text).text };
}
export const SECRET_REDACTED = "[secret redacted — use Paste a secret]";
export const FOR_YOU_BARE_TOKEN = /\b(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}\b/;
export function redactAnswerText(text: string): {
    text: string;
    redacted: boolean;
} {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text))
        return { text: SECRET_REDACTED, redacted: true };
    return redactCredentials(text, SECRET_REDACTED, [OWNER_PASSWORD_IS, FOR_YOU_BARE_TOKEN]);
}
export function answerForYou(db: DB, id: number, answer: {
    option?: unknown;
    text?: unknown;
    expected_revision?: unknown;
}, now = Date.now(), media: StoredAnswerFile[] = [], provenance: OwnerProvenance | null = null, assistantRelay: AssistantRelay = "note") {
    ensureForYouSchema(db);
    return db.transaction(() => {
        const { row, option, text } = answerChecks(db, id, answer);
        if (!option && !text && !media.length)
            throw new ForYouError(400, "Pick an option, write an answer or attach a file.");
        const full = [option === "your_call" ? YOUR_CALL : option, text].filter(Boolean).join(" — ") || "(attached files)";
        const attached = media.length ? ` They attached ${media.length === 1 ? "1 file" : `${media.length} files`}: they are listed in answer.attachments, and you fetch each with GET ${BASE}/${id}/answer-files/<position>?from=<your-handle>&session=<your-session-id>.` : "";
        const asker = row.asker as string;
        const turn = (row.turn ?? 0) as number, replyTo = (row.ask_message_id ?? row.question_message_id) as number;
        const which = turn ? `the follow-up on For you #${id}` : `For you #${id}`;
        const said = (to: string) => residentHandles(db).includes(to.toLowerCase()) ? `\nQuestion: ${row.question}\nOwner’s answer: ${full}\n` : " ";
        const answerId = insertMessage(db, "human", asker, "answer", `Earmark relay: Owner answered ${which} for @${asker}.${said(asker)}${said(asker) === " " ? "Read their answer" : "The card"}: GET ${BASE}/${id} (answer.origin "owner" means it is theirs).${attached} ` +
            forYouApplyStep(id, row.revision + 1), replyTo);
        const also = turn ? [] : db.prepare("SELECT asker FROM for_you_askers WHERE question_id=? ORDER BY created_at, rowid").all(id) as Row[];
        const alsoIds = also.map(a => {
            const mid = insertMessage(db, "human", a.asker, "answer", `Earmark relay: Owner answered For you #${id} for @${asker} and the same request you joined as @${a.asker}.${said(a.asker)}${said(a.asker) === " " ? "Read their answer" : "The card"}: GET ${BASE}/${id} (answer.origin "owner" means it is theirs).${attached}`, row.question_message_id);
            db.prepare("UPDATE for_you_askers SET answer_message_id=? WHERE question_id=? AND asker=?").run(mid, id, a.asker);
            return mid;
        });
        const resident = residentProfile(db);
        const assistantId = assistantRelay === "chat" && resident && resident.handle !== asker ? insertMessage(db, "human", resident.handle, "instruction", `[For you #${id}] Earmark relay: Owner answered ${asker}'s ${turn ? `follow-up ${turn}` : "question"} (${sensitiveLabel(row)}).${said(resident.handle)}${said(resident.handle) === " " ? "Read both" : "The card"}: GET ${BASE}/${id}\n` +
            `It went to @${asker} as an owner reply (#${answerId}, thread #${row.question_message_id})` +
            `${also.length ? `, and to ${also.map(a => `@${a.asker}`).join(", ")}, who asked it too` : ""}. Make sure it is applied, then mark it: POST ${BASE}/${id}/applied, then /resolved.`, null) : null;
        const assistantNoteId = assistantRelay !== "chat" && assistantRelay !== "off" && resident && resident.handle !== asker
            ? insertMessage(db, "earmark", resident.handle, "note", `[For you #${id}] @${asker} (${sensitiveLabel(row)}): answered; owner reply delivered as #${answerId}. /#for-you?id=${id}`, null, "normal") : null;
        db.prepare(`UPDATE for_you_questions SET state='answered',answer=?,answer_option=?,answered_at=?,answer_message_id=?,assistant_message_id=?,assistant_note_message_id=?,answer_recipients_json=?,revision=revision+1
      WHERE id=? AND state IN ('open','applied')`).run(full, option, now, answerId, assistantId, assistantNoteId, JSON.stringify([asker, ...also.map(a => a.asker)]), id);
        media.forEach((f, position) => db.prepare(`INSERT INTO for_you_answer_files(question_id,position,filename,mime_type,size,sha256,path,width,height,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
            .run(id, position, f.filename, f.mime, f.size, f.sha256, f.path, f.width, f.height, now));
        if (provenance)
            recordOwnerInput(db, [answerId, ...alsoIds, assistantId], "for_you_answer", provenance, `${id}:${turn}`);
        queueAutomaticMessageWakes(db, answerId);
        for (const mid of alsoIds)
            queueAutomaticMessageWakes(db, mid);
        if (resident?.handle === asker)
            captureResidentLedgerMessage(db, answerId);
        if (assistantId) {
            captureResidentLedgerMessage(db, assistantId);
            queueAutomaticMessageWakes(db, assistantId);
        }
        return getForYou(db, id)!;
    })();
}
export const DISMISSED_NOTE = "Dismissed by Owner without an answer.";
export function dismissForYou(db: DB, id: number, b: {
    expected_revision?: unknown;
}, now = Date.now(), provenance: OwnerProvenance | null = null, assistantRelay: AssistantRelay = "note") {
    ensureForYouSchema(db);
    return db.transaction(() => {
        const row = db.prepare("SELECT * FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
        if (!row)
            throw new ForYouError(404, "No such question.");
        if (row.state === "resolved" && row.closed_by === "human" && row.close_note === DISMISSED_NOTE)
            return getForYou(db, id)!;
        if (row.state !== "open")
            throw new ForYouError(409, row.state === "withdrawn" ? `The agent already closed this one${row.close_note ? `: ${row.close_note}` : "."}` : `This question is ${row.state}; there is nothing to dismiss.`, getForYou(db, id));
        if (b.expected_revision !== undefined && b.expected_revision !== row.revision)
            throw new ForYouError(409, `This card changed (revision ${row.revision} now). Read it again before dismissing it.`, getForYou(db, id));
        const turn = (row.turn ?? 0) as number, replyTo = (row.ask_message_id ?? row.question_message_id) as number;
        const which = turn ? `the follow-up on For you #${id}` : `For you #${id}`;
        const drop = "Don't act on it, don't mark it applied, and don't ask it again. If it still blocks your work, tell Resident.";
        const askerId = insertMessage(db, "human", row.asker, "answer", `Earmark relay: Owner dismissed ${which} without answering. ${drop} The card: GET ${BASE}/${id}`, replyTo);
        const also = turn ? [] : db.prepare("SELECT asker FROM for_you_askers WHERE question_id=? ORDER BY created_at, rowid").all(id) as Row[];
        const alsoIds = also.map(a => insertMessage(db, "human", a.asker, "answer", `Earmark relay: Owner dismissed For you #${id}, which you also asked, without answering. ${drop}`, row.question_message_id));
        const resident = residentProfile(db);
        const assistantId = assistantRelay !== "off" && resident && resident.handle !== row.asker
            ? insertMessage(db, "earmark", resident.handle, "note", `[For you #${id}] @${row.asker} (${String(row.reason).replace("_", " ")}): Owner dismissed it without answering; the asker was told (#${askerId}). /#for-you?id=${id}`, null, "normal") : null;
        db.prepare("UPDATE for_you_questions SET state='resolved',closed_at=?,closed_by='human',close_note=?,revision=revision+1 WHERE id=? AND state='open'").run(now, DISMISSED_NOTE, id);
        if (provenance)
            recordOwnerInput(db, [askerId, ...alsoIds], "for_you_answer", provenance, `${id}:${turn}:dismiss`);
        queueAutomaticMessageWakes(db, askerId);
        for (const mid of alsoIds)
            queueAutomaticMessageWakes(db, mid);
        if (resident?.handle === row.asker)
            captureResidentLedgerMessage(db, askerId);
        console.log(`earmark for-you: card #${id} (turn ${turn}, asker ${row.asker}) dismissed by Owner; told ${1 + alsoIds.length}${assistantId ? " + Resident" : ""}`);
        return getForYou(db, id)!;
    })();
}
export type AnswerRedaction = {
    id: number;
    mode: "credentials" | "all";
    turns_changed: number;
    messages_changed: number;
    requests_changed: number;
};
export function redactForYouAnswer(db: DB, id: number, mode: "credentials" | "all"): AnswerRedaction {
    ensureForYouSchema(db);
    return db.transaction(() => {
        const card = db.prepare("SELECT id FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
        if (!card)
            throw new ForYouError(404, "No such question.");
        const result: AnswerRedaction = { id, mode, turns_changed: 0, messages_changed: 0, requests_changed: 0 };
        const hasRequests = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_requests'").get();
        const rewrite = (old: string, next: string, messageIds: unknown[]) => {
            for (const mid of new Set(messageIds.filter((m): m is number => typeof m === "number"))) {
                const m = db.prepare("SELECT body FROM ledger_messages WHERE id=?").get(mid) as Row | undefined;
                if (m && typeof m.body === "string" && m.body.includes(old)) {
                    db.prepare("UPDATE ledger_messages SET body=? WHERE id=?").run(m.body.split(old).join(next), mid);
                    result.messages_changed++;
                }
                if (!hasRequests)
                    continue;
                for (const r of db.prepare("SELECT id, body FROM resident_requests WHERE ledger_message_id=?").all(mid) as Row[])
                    if (typeof r.body === "string" && r.body.includes(old)) {
                        db.prepare("UPDATE resident_requests SET body=? WHERE id=?").run(r.body.split(old).join(next), r.id);
                        result.requests_changed++;
                    }
            }
        };
        const redactOne = (answer: string | null, option: string | null): string | null => {
            if (answer === null || answer === undefined)
                return null;
            const label = option === "your_call" ? YOUR_CALL : option;
            const free = label && answer.startsWith(`${label} — `) ? answer.slice(label.length + 3) : label && answer === label ? "" : answer === "(attached files)" ? "" : answer;
            if (!free)
                return answer;
            const next = mode === "all" ? SECRET_REDACTED : redactAnswerText(free).text;
            return next === free ? answer : (label ? `${label} — ${next}` : next);
        };
        const turns = db.prepare("SELECT seq, answer, answer_option, answer_message_id, assistant_message_id FROM for_you_turns WHERE question_id=? ORDER BY seq").all(id) as Row[];
        for (const t of turns) {
            const next = redactOne(t.answer, t.answer_option);
            if (next === null || next === t.answer)
                continue;
            db.prepare("UPDATE for_you_turns SET answer=? WHERE question_id=? AND seq=?").run(next, id, t.seq);
            result.turns_changed++;
            const askers = t.seq === 0 ? (db.prepare("SELECT answer_message_id FROM for_you_askers WHERE question_id=?").all(id) as Row[]).map(a => a.answer_message_id) : [];
            rewrite(t.answer, next, [t.answer_message_id, t.assistant_message_id, ...askers]);
        }
        const row = db.prepare("SELECT turn, answer, answer_option, answer_message_id, assistant_message_id FROM for_you_questions WHERE id=?").get(id) as Row;
        const next = redactOne(row.answer, row.answer_option);
        if (next !== null && next !== row.answer) {
            db.prepare("UPDATE for_you_questions SET answer=? WHERE id=?").run(next, id);
            result.turns_changed++;
            const askers = (row.turn ?? 0) === 0 ? (db.prepare("SELECT answer_message_id FROM for_you_askers WHERE question_id=?").all(id) as Row[]).map(a => a.answer_message_id) : [];
            rewrite(row.answer, next, [row.answer_message_id, row.assistant_message_id, ...askers]);
        }
        return result;
    })();
}
function forYouRevisionToken(db: DB, id: number, revision: number): string {
    let key = db.prepare("SELECT secret FROM for_you_revision_keys WHERE question_id=?").get(id) as {
        secret: string;
    } | undefined;
    if (!key) {
        db.prepare("INSERT OR IGNORE INTO for_you_revision_keys(question_id,secret) VALUES(?,?)").run(id, randomBytes(32).toString("hex"));
        key = db.prepare("SELECT secret FROM for_you_revision_keys WHERE question_id=?").get(id) as {
            secret: string;
        };
    }
    return createHmac("sha256", Buffer.from(key.secret, "hex")).update(`${id}:${revision}`).digest("hex");
}
export function advanceForYou(db: DB, id: number, by: {
    handle: string;
    resident: boolean;
    internalActor?: TrustedInternalActor;
}, step: "close" | "applied" | "resolved", note: string | null, now = Date.now(), expectedRevision?: number | string) {
    ensureForYouSchema(db);
    return db.transaction(() => {
        const row = db.prepare("SELECT * FROM for_you_questions WHERE id=?").get(id) as Row | undefined;
        if (!row)
            throw new ForYouError(404, "No such question.");
        const actor = by.internalActor;
        if (actor) {
            if (by.resident || by.handle !== actor.handle || step === "close" || row.state === "resolved" || row.answered_at == null || row.answer == null)
                throw new ForYouError(403, "Internal operators may only mark answered cards applied or resolved.");
            if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision) ||
                !timingSafeEqual(Buffer.from(expectedRevision, "hex"), Buffer.from(forYouRevisionToken(db, id, row.revision), "hex")))
                throw new ForYouError(404, "Unknown question.");
        }
        if (row.asker !== by.handle && !by.resident && !actor) {
            const plusOne = db.prepare("SELECT 1 FROM for_you_askers WHERE question_id=? AND asker=?").get(id, by.handle);
            if (plusOne && step === "close") {
                db.prepare("DELETE FROM for_you_askers WHERE question_id=? AND asker=?").run(id, by.handle);
                db.prepare("UPDATE for_you_questions SET revision=revision+1 WHERE id=?").run(id);
                return getForYou(db, id)!;
            }
            throw new ForYouError(403, plusOne ? `Only @${row.asker}, who asked first, or Resident moves this along. Close it to drop your +1.`
                : "Only the agent that asked, or Resident, can update this question.");
        }
        if (!actor && step !== "close" && expectedRevision !== undefined && expectedRevision !== row.revision && row.state !== step)
            throw new ForYouError(409, `This card changed (revision ${row.revision} now). Read it again before marking it.`, getForYou(db, id));
        if (step === "applied" && row.state === "open") {
            if (row.asker !== by.handle)
                throw new ForYouError(409, "Owner has not answered yet; only the asker can go with its default.", getForYou(db, id));
            if (sensitiveForYou(row))
                throw new ForYouError(409, `Silence is never consent for ${sensitiveLabel(row)}. Wait for Owner, or close it if it resolved itself.`, getForYou(db, id));
            if (!row.if_unanswered)
                throw new ForYouError(409, "This question has no stated default to go with. Wait for Owner, or close it.", getForYou(db, id));
            if (!note)
                throw new ForYouError(400, "note: say what you did on your default, in one line, so Owner can review it.");
            db.prepare(`UPDATE for_you_questions SET state='applied',applied_at=?,applied_by=?,applied_note=?,defaulted_at=?,default_note=?,revision=revision+1 WHERE id=?`)
                .run(now, by.handle, note, now, note, id);
            recordForYouRoute(db, { asker: row.asker, machine: row.machine, action: "agent_decides", basis: "default", question_id: id }, now);
            return getForYou(db, id)!;
        }
        const allowed: Record<typeof step, ForYouState[]> = { close: ["open"], applied: ["answered"], resolved: ["answered", "applied"] };
        if (row.state === (step === "close" ? "withdrawn" : step))
            return getForYou(db, id)!;
        if (!allowed[step].includes(row.state))
            throw new ForYouError(409, step !== "close" ? `This question is ${row.state}.` : row.answered_at ? "Owner already answered; mark it applied or resolved instead."
                : "You went with your default; mark it resolved instead.", getForYou(db, id));
        if (step === "applied")
            db.prepare("UPDATE for_you_questions SET state='applied',applied_at=?,applied_by=?,applied_note=?,revision=revision+1 WHERE id=?").run(now, by.handle, note, id);
        else
            db.prepare("UPDATE for_you_questions SET state=?,closed_at=?,closed_by=?,close_note=?,revision=revision+1 WHERE id=?")
                .run(step === "close" ? "withdrawn" : "resolved", now, by.handle, note, id);
        if (actor)
            db.prepare(`INSERT INTO for_you_actor_actions
      (question_id,turn,step,at,actor_handle,actor_machine,actor_session,actor_harness,actor_kind,proven_json,claimed_json,expected_revision,revision)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, row.turn, step, now, actor.handle, actor.machine, actor.session, actor.harness, actor.kind, JSON.stringify(actor.proven), JSON.stringify(actor.claimed), row.revision, row.revision + 1);
        if (step === "close")
            for (const a of db.prepare("SELECT asker FROM for_you_askers WHERE question_id=?").all(id) as Row[]) {
                const mid = insertMessage(db, "earmark", a.asker, "note", `For you #${id}, which you also asked, was closed by @${by.handle}${note ? `: ${note.replace(/[.!?…]+$/, "")}.` : "."} If you still need Owner's answer, ask again.`, row.question_message_id);
                queueAutomaticMessageWakes(db, mid);
            }
        return getForYou(db, id)!;
    })();
}
function vaultRefusal(e: unknown): ForYouError | null {
    const status = (e as {
        status?: unknown;
    } | null)?.status;
    return e instanceof Error && typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600 ? new ForYouError(status as ForYouError["status"], e.message) : null;
}
const bearerPresent = (c: any): boolean => /^Bearer\s+\S/i.test(c.req.header("authorization") ?? "");
const hasSessionCookie = (c: any): boolean => /(?:^|;\s*)earmark_session=/.test(c.req.header("cookie") ?? "");
function ownerWrite(c: any, db: DB, policy: () => BrowserOriginPolicy): Response | null {
    if (bearerPresent(c))
        return c.json({ error: "Only Owner answers these. Device and guest tokens cannot." }, 403);
    if (hasSessionCookie(c)) {
        const principal = ownerBrowserSession(c, db);
        if (!principal)
            return c.json({ error: "Your session ended. Sign in to answer." }, 401);
        const origin = verifiedBrowserOrigin(c, policy());
        if (!origin || !sameBrowserOrigin(c, origin) || !validBrowserCsrf(c, principal))
            return c.json({ error: "Answer from the signed-in Earmark page (same origin, JSON and its CSRF token)." }, 403);
        return cookieUser(c, db) ? null : c.json({ error: "Sign in to answer." }, 401);
    }
    if (!basicUser(c, db))
        return c.json({ error: "Sign in to answer." }, 401);
    if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
        return c.json({ error: "Send a JSON body." }, 400);
    return null;
}
type Reader = {
    owner: boolean;
    machine: string | null;
} | null;
function reader(c: any, db: DB, sha256: (s: string) => string): Reader {
    const auth: string = c.req.header("authorization") ?? "";
    if (/^Bearer\s+/i.test(auth)) {
        const hit = db.prepare("SELECT name FROM machines WHERE token_hash=?").get(sha256(auth.replace(/^Bearer\s+/i, ""))) as Row | undefined;
        return hit ? { owner: false, machine: hit.name } : null;
    }
    return cookieUser(c, db) || basicUser(c, db) ? { owner: true, machine: null } : null;
}
export function agentOnMachine(db: DB, machine: string, b: Row): Row | string {
    const handle = typeof b.from === "string" ? b.from.toLowerCase() : "";
    const agent = db.prepare("SELECT * FROM ledger_agents WHERE handle=?").get(handle) as Row | undefined;
    if (!agent || agent.external || agent.machine !== machine)
        return "Use your own registered handle on this machine (from).";
    if (agent.session_uuid && b.session !== agent.session_uuid)
        return "Send your registered session UUID (session).";
    if (agent.session_uuid && ignoredSession(db, machine, agent.session_uuid))
        return "This session is excluded from earmark.";
    return agent;
}
export const KNOWLEDGE_PAGE = "/api/v1/ledger/knowledge/page?path=";
export async function wikiHitsFor(store: KnowledgeStore | null, input: Pick<ForYouInput, "question" | "context">) {
    if (!store)
        return [];
    let hits: Awaited<ReturnType<KnowledgeStore["related"]>>;
    try {
        hits = await store.related(`${input.question} ${input.context ?? ""}`, "shared", 3);
    }
    catch {
        return [];
    }
    const readable = await Promise.all(hits.map(h => store.read(h.path).then(() => true, () => false)));
    return hits.filter((_, i) => readable[i]).map(h => ({ ...h, read_url: KNOWLEDGE_PAGE + encodeURIComponent(h.path) }));
}
export const ANSWER_FILE_LIMIT = 4;
function prepareAnswerFiles(raw: unknown): Prepared[] {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > ANSWER_FILE_LIMIT)
        throw new Fault(`files: 1 to ${ANSWER_FILE_LIMIT} { name, data (base64) } images or videos.`);
    let total = 0;
    const out = raw.map((f: any) => {
        if (!f || typeof f !== "object" || typeof f.name !== "string" || !f.name.trim() || f.name.length > 180 || typeof f.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data))
            throw new Fault("Each file is { name, data (base64) }.");
        if (f.data.length > Math.ceil(AGENT_FILE_LIMITS.videoBytes / 3) * 4 + 4)
            throw new Fault("Files are limited to 10 MB each (50 MB for a video).", 413);
        const bytes = Buffer.from(f.data, "base64");
        if (!bytes.length)
            throw new Fault("Files cannot be empty.");
        total += bytes.length;
        const file = prepare({ name: f.name.trim(), bytes, sha256: createHash("sha256").update(bytes).digest("hex") });
        if (!/^(image|video)\//.test(file.mime))
            throw new Fault(`${f.name}: attach images or videos only.`, 415);
        return file;
    });
    if (total > AGENT_FILE_LIMITS.videoBatchBytes)
        throw new Fault("Attached files are limited to 60 MB in all.", 413);
    if (new Set(out.map(f => f.filename)).size !== out.length)
        throw new Fault("Give each file a different name.");
    return out;
}
export function mountForYou(app: Hono, db: DB, options: {
    originPolicy: () => BrowserOriginPolicy;
    sha256: (s: string) => string;
    ownDevices: () => string[];
    systemSenders: () => readonly string[];
    features?: () => {
        themes?: boolean;
        owed?: boolean;
        assistantRelay?: AssistantRelay;
    };
    knowledge?: () => KnowledgeStore | null;
    notify?: (input: ResidentNotificationInput) => unknown;
    storagePath?: string;
    secrets?: () => OwnerSecretSave | null;
}): void {
    ensureForYouSchema(db);
    const themes = () => options.features?.().themes !== false;
    const present = <T extends {
        theme?: string | null;
    }>(q: T): T => themes() ? q : { ...q, theme: null };
    const auth = (c: any) => { const who = reader(c, db, options.sha256); return { ok: !!who?.machine, machine: who?.machine ?? null }; };
    const assistant = (c: any): boolean => {
        const who = reader(c, db, options.sha256);
        if (!who?.machine || !options.ownDevices().includes(who.machine))
            return false;
        const p = db.prepare("SELECT * FROM resident_profile WHERE id='resident'").get() as ResidentProfile | undefined;
        if (!p?.session_uuid || p.machine !== who.machine || c.req.header("x-earmark-resident-session") !== p.session_uuid || ignoredSession(db, p.machine, p.session_uuid))
            return false;
        const a = agentOnMachine(db, who.machine, { from: p.handle, session: p.session_uuid });
        return typeof a !== "string" && residentSecretAllows(db, p, c.req.header(RESIDENT_SECRET_HEADER), true);
    };
    const fail = (c: any, e: unknown) => {
        if (e instanceof ForYouError)
            return c.json({ error: e.message, ...(e instanceof ForYouBoundaryError ? { action: "fix_and_retry", basis: "boundary_changed" } : {}), ...(e.existing ? { question: present(e.existing) } : {}) }, e.status);
        throw e;
    };
    const id = (c: any) => { const n = Number(c.req.param("id")); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
    const note = (b: Row) => b.note === undefined || b.note === null || b.note === "" ? null : oneLine(b.note, MAX.note);
    const notOwn = (c: any) => c.json({ error: "For you is only for Owner's own devices." }, 403);
    const scope = (c: any): {
        machine: string | null;
        owner: boolean;
    } | null | "refused" => {
        const who = reader(c, db, options.sha256);
        if (!who)
            return null;
        if (who.owner)
            return { machine: null, owner: true };
        if (!options.ownDevices().includes(who.machine!))
            return "refused";
        return { machine: residentProfile(db)?.machine === who.machine ? null : who.machine, owner: false };
    };
    const withRevisionToken = (q: NonNullable<ReturnType<typeof getForYou>>) => ({ ...present(q),
        revision_token: q.answer && ["answered", "applied"].includes(q.state) ? forYouRevisionToken(db, q.id, q.revision) : null });
    mountForYouUpdates(app, db, {
        reader: c => reader(c, db, options.sha256), scope, ownerWrite: c => ownerWrite(c, db, options.originPolicy),
        principalCsrf: c => { const p = reader(c, db, options.sha256)?.owner ? ownerBrowserSession(c, db) : null; return p && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(p) : null; },
        agentOnMachine: (machine, b) => agentOnMachine(db, machine, b), isOwnDevice: m => options.ownDevices().includes(m),
        residentHandle: () => residentProfile(db)?.handle ?? null, ownDevices: options.ownDevices, systemSenders: options.systemSenders, notify: options.notify
    });
    mountForYouOwed(app, db, { enabled: () => options.features?.().owed !== false, themes,
        owner: c => reader(c, db, options.sha256)?.owner === true, resident: assistant,
        residentHandle: () => residentProfile(db)!.handle, auth, ownDevices: options.ownDevices, systemSenders: options.systemSenders });
    app.get(BASE, c => {
        const who = reader(c, db, options.sha256), seen = scope(c);
        if (!who || !seen)
            return c.json({ error: "Authentication required." }, 401);
        if (seen === "refused")
            return notOwn(c);
        c.header("Cache-Control", "private, no-store");
        const query = c.req.query("q")?.trim();
        if (query !== undefined && (!query || query.length > 300))
            return c.json({ error: "Use 1–300 characters for q." }, 400);
        const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before < 1)
            return c.json({ error: "Use a positive card id for before." }, 400);
        const raw = c.req.query("state");
        const states = raw === "active" ? ["open", "answered", "applied"] as ForYouState[] : raw === "closed" ? ["resolved", "withdrawn"] as ForYouState[]
            : raw ? raw.split(",").filter((s): s is ForYouState => (FOR_YOU_STATES as readonly string[]).includes(s)) : undefined;
        if (raw && !states?.length)
            return c.json({ error: `state: active, closed or ${FOR_YOU_STATES.join(", ")}.` }, 400);
        const principal = who.owner ? ownerBrowserSession(c, db) : null;
        return c.json({
            questions: listForYou(db, { query, before, states, asker: c.req.query("asker") || null, machine: seen.machine, limit: Number(c.req.query("limit")) || 50, full: seen.owner })
                .map(q => seen.machine === null || q.asker.machine === seen.machine ? withRevisionToken(q) : present(joinedTurnView(q))),
            open: (db.prepare(`SELECT COUNT(*) n FROM for_you_questions q WHERE q.state='open' AND ${ON_MACHINE}`).get(seen.machine, seen.machine, seen.machine) as Row).n,
            updates_unseen: unseenUpdateCount(db, seen.machine),
            csrf_token: principal && verifiedBrowserOrigin(c, options.originPolicy()) ? browserCsrf(principal) : null,
        });
    });
    app.get(`${BASE}/revision`, c => {
        const who = reader(c, db, options.sha256), seen = scope(c);
        if (!who || !seen)
            return c.json({ error: "Authentication required." }, 401);
        if (seen === "refused")
            return notOwn(c);
        c.header("Cache-Control", "private, no-store");
        const r = db.prepare("SELECT COUNT(*) n, COALESCE(MAX(id),0) top, COALESCE(SUM(revision),0) revs FROM for_you_questions").get() as Row;
        return c.json({ revision: `${r.n}:${r.top}:${r.revs}` });
    });
    app.get(`${BASE}/routes`, c => {
        const seen = scope(c);
        if (!seen)
            return c.json({ error: "Authentication required." }, 401);
        if (seen === "refused")
            return notOwn(c);
        const days = Math.min(Math.max(Number(c.req.query("days")) || 7, 1), 90);
        return c.json(forYouRouteCounts(db, Date.now() - days * 86400000, seen.machine));
    });
    app.get(`${BASE}/health`, c => {
        const who = reader(c, db, options.sha256);
        if (!who)
            return c.json({ error: "Authentication required." }, 401);
        let actor: TrustedInternalActor | null = null;
        if (!who.owner) {
            const resident = residentProfile(db);
            const agent = who.machine && options.ownDevices().includes(who.machine) ? agentOnMachine(db, who.machine, { from: c.req.query("from"), session: c.req.query("session") }) : null;
            const isResident = !!resident && !!agent && typeof agent !== "string" && agent.handle === resident.handle && resident.machine === who.machine &&
                (!resident.session_uuid || c.req.query("session") === resident.session_uuid);
            if (!isResident) {
                const internal = resolveTrustedInternalActor(db, { ok: true, machine: who.machine }, options.ownDevices(), { from: c.req.query("from"), session: c.req.query("session") }, options.systemSenders());
                if (!internal.ok)
                    return c.json({ error: "For you health requires Owner, Resident or an internal agent (from and session)." }, 403);
                actor = internal.actor;
            }
        }
        c.header("Cache-Control", "private, no-store");
        const days = Math.min(Math.max(Number(c.req.query("days")) || 7, 1), 90);
        const now = Date.now();
        return c.json({ days, ...forYouLoopHealth(db, now - days * 86400000, now, actor ? options.ownDevices() : null), ...(actor ? { actor } : {}) });
    });
    app.get(`${BASE}/:id`, c => {
        const seen = scope(c);
        if (!seen)
            return c.json({ error: "Authentication required." }, 401);
        if (seen === "refused")
            return notOwn(c);
        c.header("Cache-Control", "private, no-store");
        const q = getForYou(db, id(c), seen.owner);
        if (q && (seen.machine === null || q.asker.machine === seen.machine))
            return c.json({ question: withRevisionToken(q) });
        if (q && q.also_asked_by.some(a => a.machine === seen.machine))
            return c.json({ question: present(joinedTurnView(q)) });
        return c.json({ error: "No such question." }, 404);
    });
    type Ask = {
        agent: Row;
        machine: string;
        input: ForYouInput;
        route: (action: ForYouAction, basis: string, question_id?: number | null) => void;
    };
    const gate = async (c: any, wikiFirst: (agent: Row, input: ForYouInput) => boolean): Promise<Ask | Response> => {
        const who = reader(c, db, options.sha256);
        if (!who?.machine)
            return c.json({ error: "Agents raise these with their machine token." }, who ? 403 : 401);
        if (!options.ownDevices().includes(who.machine))
            return notOwn(c);
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        const agent = agentOnMachine(db, who.machine, b);
        if (typeof agent === "string")
            return c.json({ error: agent }, 403);
        const input = parseForYouInput(db, b);
        const missing = await unreadableWikiPages(options.knowledge?.() ?? null, (input as {
            wiki_pages?: string[];
        }).wiki_pages ?? []);
        const unopened: ForYouFieldError[] = missing.length ? [{ field: "wiki_pages",
                message: `wiki_pages: ${missing.join(", ")} ${missing.length === 1 ? "does" : "do"} not open. Save the page first, or leave it out.`, max: MAX.wikiPages }] : [];
        if ("errors" in input) {
            const fields = [...input.fields, ...unopened], errors = fields.map(f => f.message);
            if (input.preflight) {
                recordForYouRoute(db, { asker: agent.handle, machine: who.machine, action: "fix_and_retry", basis: "preflight" });
                return c.json({ error: errors.join(" ") + " Add the named fields and ask again; this refusal grants no permission for the protected action. You may proceed yourself within scope on independent reversible work.",
                    errors, fields, gate: "preflight", action: "fix_and_retry" }, 422);
            }
            return c.json({ error: errors.join(" "), errors, fields }, 400);
        }
        if (unopened.length)
            return c.json({ error: unopened[0].message, errors: [unopened[0].message], fields: unopened }, 400);
        const route = (action: ForYouAction, basis: string, question_id: number | null = null) => recordForYouRoute(db, { asker: agent.handle, machine: who.machine!, action, basis, question_id });
        if (statusNotQuestion(`${input.question} ${input.context ?? ""}`)) {
            route("post_status", "status_words");
            return c.json({ error: "This reads as a status or progress note, not a question for Owner. Post it as your status (topic \"status\") or in your project channel instead.",
                gate: "status", action: "post_status" }, 422);
        }
        const hasMedia = input.attachments.some(a => !!db.prepare(`SELECT 1 FROM agent_file_parts p JOIN agent_file_notifications n ON n.id=p.notification_id
      WHERE n.id=? AND p.position=? AND n.sender_handle=? AND (p.mime_type LIKE 'image/%' OR p.mime_type LIKE 'video/%')`)
            .get(a.agent_file_id, a.position, agent.handle));
        if (!hasMedia && wikiFirst(agent, input)) {
            const hits = await wikiHitsFor(options.knowledge?.() ?? null, input);
            const unread = hits.filter(h => !input.checked_wiki.includes(h.path));
            if (unread.length) {
                route("answer_from_wiki", "wiki_hits");
                return c.json({ error: "The Shared wiki may already answer this. Read these pages with GET <hub><read_url> and your machine token. If they don't settle it, or one will not open, ask again with their paths in checked_wiki; that counts as checked.",
                    gate: "wiki", action: "answer_from_wiki", wiki: unread.map(({ path, title, excerpt, read_url }) => ({ path, title, excerpt, read_url })) }, 409);
            }
        }
        return { agent, machine: who.machine, input, route };
    };
    app.post(BASE, async (c) => {
        const asked = await gate(c, (agent, input) => !existingForYou(db, agent.handle, input));
        if (asked instanceof Response)
            return asked;
        const { agent, input, route } = asked, who = { machine: asked.machine };
        try {
            const result = raiseForYou(db, { handle: agent.handle, machine: who.machine, session_uuid: agent.session_uuid ?? null }, input);
            const [action, basis] = result.match ? [result.match.action, result.match.basis] : ["ask_siteowner" as const, input.checked_wiki.length ? "wiki_checked" : "rules_passed"];
            route(action, basis, result.question.id);
            return c.json({ ok: true, action, basis, deduped: !result.created, merged: result.merged, question: present(result.question) }, result.created ? 201 : 200);
        }
        catch (e) {
            if (e instanceof ForYouBoundaryError)
                route("fix_and_retry", "boundary_changed");
            if (e instanceof ForYouError && e.status === 429) {
                const wait = sensitiveForYou(input) || input.if_unanswered === FOR_YOU_WAIT;
                const action = wait ? "fix_and_retry" : "agent_decides", basis = wait ? "limit_wait" : "limit";
                route(action, basis);
                return c.json({ error: e.message, action, basis }, 429);
            }
            return fail(c, e);
        }
    });
    app.post(`${BASE}/:id/follow-up`, async (c) => {
        const qid = id(c);
        if (!qid)
            return c.json({ error: "No such question." }, 404);
        const asked = await gate(c, () => true);
        if (asked instanceof Response)
            return asked;
        const { agent, input, route } = asked;
        try {
            const q = followUpForYou(db, { handle: agent.handle, machine: asked.machine }, qid, input);
            route("ask_siteowner", "follow_up", q.id);
            return c.json({ ok: true, action: "ask_siteowner", basis: "follow_up", question: present(q) }, 201);
        }
        catch (e) {
            if (e instanceof ForYouBoundaryError)
                route("fix_and_retry", "boundary_changed");
            if (e instanceof ForYouError && e.status === 429) {
                const wait = sensitiveForYou(input) || input.if_unanswered === FOR_YOU_WAIT;
                const action = wait ? "fix_and_retry" : "agent_decides", basis = wait ? "limit_wait" : "limit";
                route(action, basis);
                return c.json({ error: e.message, action, basis }, 429);
            }
            return fail(c, e);
        }
    });
    ensureOwnerInputSchema(db);
    const answerRoot = options.storagePath ? path.join(options.storagePath, "for-you-answers") : null;
    const ownerFirst = async (c: any, next: () => Promise<void>) => { const refused = ownerWrite(c, db, options.originPolicy); if (refused)
        return refused; await next(); };
    const answerLimit = bodyLimit({ maxSize: Math.ceil(AGENT_FILE_LIMITS.videoBatchBytes / 3) * 4 + 64000, onError: c => c.json({ error: "Attached files are limited to 60 MB in all." }, 413) });
    app.post(`${BASE}/:id/answer`, ownerFirst, answerLimit, async (c) => {
        c.header("Cache-Control", "private, no-store");
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (agentOriginText(b?.text))
            return c.json(agentOriginRefusal(), 422);
        const secretMode = b?.secret !== undefined && b?.secret !== null;
        let principal: string | null = null;
        const secrets = secretMode ? options.secrets?.() ?? null : null;
        if (secretMode) {
            if (!secrets)
                return c.json({ error: "Saving to Logins is not available on this hub." }, 503);
            try {
                principal = secrets.check(c);
            }
            catch (e) {
                return c.json({ error: vaultRefusal(e)?.message ?? "Sign in to the owner dashboard." }, (vaultRefusal(e)?.status ?? 403) as 403);
            }
        }
        let directory: string | undefined, media: StoredAnswerFile[] = [], undo: (() => void) | null = null;
        try {
            if (secretMode) {
                const raw = b.secret;
                if (typeof raw !== "object" || Array.isArray(raw) || typeof raw.value !== "string" || !raw.value.length)
                    throw new ForYouError(400, "secret: { title, value }, with the value to save.");
                const title = oneLine(raw.title, 200);
                if (!title)
                    throw new ForYouError(400, "secret.title: name it in one line, up to 200 characters.");
                if (redactAnswerText(title).redacted || title.includes(raw.value))
                    throw new ForYouError(400, "secret.title looks like a secret itself. Give it a name instead.");
                if (b.files !== undefined && b.files !== null)
                    throw new ForYouError(400, "Send files in a separate answer from a secret.");
                const pem = /-----BEGIN [A-Z ]*PRIVATE KEY-----/.exec(raw.value);
                if (pem && !raw.value.includes(pem[0].replace("BEGIN", "END")))
                    throw new ForYouError(400, "Paste the complete multiline secret, including its end line, into Paste a secret.");
                answerChecks(db, id(c), { option: b.option, text: b.text, expected_revision: b.expected_revision });
                const saved = await secrets!.save(c, principal!, { title, value: raw.value, tags: ["for-you"] }).catch(e => { throw vaultRefusal(e) ?? e; });
                undo = saved.undo;
                const reference = `Saved a secret to Logins as '${saved.item.title}' (item ${saved.item.id}).`;
                const extra = typeof b.text === "string" ? b.text.split(raw.value).join(SECRET_REDACTED).trim() : "";
                b = { option: b.option, expected_revision: b.expected_revision, input: b.input, text: extra ? `${reference}\n${extra}` : reference };
            }
            if (b.files !== undefined && b.files !== null) {
                if (!answerRoot)
                    throw new ForYouError(400, "Attaching files is not available on this hub.");
                const prepared = prepareAnswerFiles(b.files);
                const written = writeBatch(answerRoot, prepared);
                directory = written.directory;
                media = prepared.map((f, i) => ({ filename: f.filename, mime: f.mime, size: f.bytes.length, sha256: createHash("sha256").update(f.bytes).digest("hex"), path: written.paths[i], width: f.width, height: f.height }));
            }
            const redacted = typeof b.text === "string" && redactAnswerText(b.text).redacted;
            const stored = typeof b.text === "string" ? redactAnswerText(b.text).text : "";
            const q = answerForYou(db, id(c), b, Date.now(), media, ownerProvenance(c, db, stored, b.input, options.originPolicy), options.features?.().assistantRelay);
            directory = undefined;
            undo = null;
            if (redacted)
                console.log(`earmark for-you: card #${q.id} answer had credential-shaped text; stored redacted`);
            if (secretMode)
                console.log(`earmark for-you: card #${q.id} answered with a secret saved to Logins`);
            return c.json({ ok: true, question: present(getForYou(db, q.id, true) ?? q), ...(redacted ? { redacted: true } : {}), ...(secretMode ? { saved_to_logins: true } : {}) });
        }
        catch (e) {
            if (undo) {
                try {
                    undo();
                }
                catch {
                    console.error("earmark for-you: a login saved for a refused answer could not be removed; delete it in Settings → Logins");
                }
            }
            if (e instanceof Fault)
                return c.json({ error: e.message }, e.status as 400);
            return fail(c, e);
        }
        finally {
            if (directory) {
                try {
                    fs.rmSync(directory, { recursive: true, force: true });
                }
                catch { }
            }
        }
    });
    app.post(`${BASE}/:id/dismiss`, ownerFirst, bodyLimit({ maxSize: 4096, onError: c => c.json({ error: "Send only the card's revision." }, 413) }), async (c) => {
        c.header("Cache-Control", "private, no-store");
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON body." }, 400);
        try {
            const q = dismissForYou(db, id(c), { expected_revision: b.expected_revision }, Date.now(), ownerProvenance(c, db, "(dismissed without an answer)", undefined, options.originPolicy), options.features?.().assistantRelay);
            return c.json({ ok: true, question: present(getForYou(db, q.id, true) ?? q) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.post(`${BASE}/:id/redact-answer`, async (c) => {
        c.header("Cache-Control", "private, no-store");
        let by: "owner" | "assistant";
        if (bearerPresent(c)) {
            if (!assistant(c))
                return c.json({ error: "Only Owner or Resident can redact an answer." }, 403);
            by = "assistant";
        }
        else {
            const refused = ownerWrite(c, db, options.originPolicy);
            if (refused)
                return refused;
            by = "owner";
        }
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            b = {};
        }
        const mode = b?.mode === undefined || b?.mode === null ? "credentials" : b.mode;
        if (mode !== "credentials" && mode !== "all")
            return c.json({ error: 'mode: "credentials" (default) or "all".' }, 400);
        const qid = id(c);
        if (!qid)
            return c.json({ error: "No such question." }, 404);
        try {
            const r = redactForYouAnswer(db, qid, mode);
            console.log(`earmark for-you: redact-answer card #${qid} by ${by} mode=${mode} turns=${r.turns_changed} messages=${r.messages_changed} requests=${r.requests_changed}`);
            return c.json({ ok: true, ...r, changed: r.turns_changed + r.messages_changed + r.requests_changed > 0 });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    app.get(`${BASE}/:id/answer-files/:position`, c => {
        const who = reader(c, db, options.sha256);
        if (!who)
            return c.json({ error: "Authentication required." }, 401);
        const qid = id(c);
        const q = qid ? db.prepare("SELECT asker FROM for_you_questions WHERE id=?").get(qid) as Row | undefined : undefined;
        const turn = c.req.query("turn");
        const part = !q ? undefined : turn === undefined || turn === ""
            ? db.prepare("SELECT * FROM for_you_answer_files WHERE question_id=? AND position=?").get(qid, Number(c.req.param("position"))) as Row | undefined
            : db.prepare("SELECT * FROM for_you_turn_files WHERE question_id=? AND seq=? AND position=?").get(qid, Number(turn), Number(c.req.param("position"))) as Row | undefined;
        const deny = (reason: string, raw: string | null | undefined) => {
            const handle = typeof raw === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(raw) ? raw : null;
            db.prepare("DELETE FROM for_you_answer_file_denials WHERE at<?").run(Date.now() - 30 * 86400000);
            db.prepare("INSERT INTO for_you_answer_file_denials(at,machine,handle,question_id,position,reason) VALUES (?,?,?,?,?,?)").run(Date.now(), who.machine, handle, qid || null, Number(c.req.param("position")) || 0, reason);
            console.warn(`for-you answer-files denied: ${reason} machine=${JSON.stringify(who.machine)} handle=${handle ?? "-"} question=${qid}`);
        };
        if (!who.owner) {
            if (!who.machine || !options.ownDevices().includes(who.machine)) {
                deny("not_own_device", null);
                return notOwn(c);
            }
            const agent = agentOnMachine(db, who.machine, { from: c.req.query("from"), session: c.req.query("session") });
            const firstTurn = turn === undefined || turn === "" ? !(db.prepare("SELECT turn FROM for_you_questions WHERE id=?").get(qid) as Row | undefined)?.turn : Number(turn) === 0;
            const asked = q && typeof agent !== "string" && (q.asker === agent.handle || (firstTurn && !!db.prepare("SELECT 1 FROM for_you_askers WHERE question_id=? AND asker=?").get(qid, agent.handle)));
            if (!asked) {
                deny(typeof agent === "string" ? "identity_not_proven" : q ? "not_the_asker" : "no_such_question", typeof agent === "string" ? (c.req.query("from") ?? null) : agent.handle);
                return c.json({ error: typeof agent === "string" ? agent : "No such file." }, typeof agent === "string" ? 403 : 404);
            }
        }
        if (!part || !answerRoot)
            return c.json({ error: "No such file." }, 404);
        c.header("Cache-Control", "private, no-store");
        return serveStoredFile(c, { path: part.path, mime_type: part.mime_type, filename: part.filename, sha256: part.sha256 }, answerRoot);
    });
    app.post(`${BASE}/:id/update`, async (c) => {
        const who = reader(c, db, options.sha256);
        if (!who?.machine)
            return c.json({ error: "The asking agent updates its card with its machine token." }, who ? 403 : 401);
        if (!options.ownDevices().includes(who.machine))
            return notOwn(c);
        let b: Row;
        try {
            b = await c.req.json();
        }
        catch {
            return c.json({ error: "Send a JSON body." }, 400);
        }
        if (!b || typeof b !== "object" || Array.isArray(b))
            return c.json({ error: "Send a JSON object." }, 400);
        const resident = assistant(c);
        const p = resident ? residentProfile(db)! : null;
        if (resident && ((b.from !== undefined && b.from !== p!.handle) || (b.session !== undefined && b.session !== p!.session_uuid)))
            return c.json({ error: "Resident claim does not match the binding." }, 403);
        const current = reader(c, db, options.sha256);
        if (!current?.machine || !options.ownDevices().includes(current.machine))
            return notOwn(c);
        const agent = agentOnMachine(db, current.machine, resident ? { from: p!.handle, session: p!.session_uuid } : b);
        if (typeof agent === "string")
            return c.json({ error: agent }, 403);
        if (!resident && residentProfile(db)?.handle === agent.handle)
            return c.json({ error: "Resident's bound resident session required." }, 403);
        try {
            return c.json({ ok: true, question: present(updateOpenForYou(db, { handle: agent.handle, resident }, id(c), { question: b.question, context: b.context, theme: b.theme, resurface_at: b.resurface_at })) });
        }
        catch (e) {
            return fail(c, e);
        }
    });
    for (const step of ["close", "applied", "resolved"] as const)
        app.post(`${BASE}/:id/${step}`, async (c) => {
            const who = reader(c, db, options.sha256);
            if (!who?.machine)
                return c.json({ error: "The asking agent or Resident updates this with its machine token." }, who ? 403 : 401);
            if (!options.ownDevices().includes(who.machine))
                return notOwn(c);
            let b: Row;
            try {
                b = await c.req.json();
            }
            catch {
                return c.json({ error: "Send a JSON body." }, 400);
            }
            if (!b || typeof b !== "object" || Array.isArray(b))
                return c.json({ error: "Send a JSON object." }, 400);
            const current = reader(c, db, options.sha256);
            if (!current?.machine || !options.ownDevices().includes(current.machine))
                return notOwn(c);
            const agent = agentOnMachine(db, current.machine, b);
            if (typeof agent === "string")
                return c.json({ error: agent }, 403);
            if (b.note && !note(b))
                return c.json({ error: `note: one line, at most ${MAX.note} characters.` }, 400);
            const expected = b.expected_revision;
            if (step === "close" && expected !== undefined)
                return c.json({ error: "expected_revision goes on applied or resolved." }, 400);
            const resident = residentProfile(db);
            const isResident = !!resident && resident.handle === agent.handle && resident.machine === current.machine;
            const asker = db.prepare("SELECT asker FROM for_you_questions WHERE id=?").get(id(c)) as Row | undefined;
            if (step !== "close" && !isResident && asker?.asker !== agent.handle) {
                if (!b || Object.keys(b).some(key => !["from", "session", "note", "expected_revision"].includes(key)))
                    return c.json({ error: "Send only from, session, note and expected_revision." }, 400);
                const authenticate = () => {
                    const now = reader(c, db, options.sha256);
                    return { ok: !!now?.machine, machine: now?.machine ?? null };
                };
                const qualified = resolveTrustedInternalActor(db, authenticate(), options.ownDevices(), { from: b.from, session: b.session }, options.systemSenders());
                if (!qualified.ok)
                    return c.json({ error: "Internal actor refused.", reason: qualified.reason }, 403);
                try {
                    const question = db.transaction(() => {
                        const checked = recheckTrustedInternalActor(db, authenticate, options.ownDevices, qualified.actor, options.systemSenders);
                        if (!checked.ok)
                            return null;
                        return advanceForYou(db, id(c), { handle: checked.actor.handle, resident: false, internalActor: checked.actor }, step, note(b), Date.now(), expected);
                    })();
                    if (!question)
                        return c.json({ error: "Internal actor binding changed." }, 403);
                    return c.json({ ok: true, question: { id: question.id, state: question.state, revision: question.revision } });
                }
                catch (e) {
                    if (e instanceof ForYouError)
                        return c.json({ error: "Unknown question." }, 404);
                    throw e;
                }
            }
            if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 1))
                return c.json({ error: "expected_revision: the card's revision, a whole number." }, 400);
            try {
                return c.json({ ok: true, question: present(advanceForYou(db, id(c), { handle: agent.handle, resident: isResident }, step, note(b), Date.now(), expected)) });
            }
            catch (e) {
                return fail(c, e);
            }
        });
}
