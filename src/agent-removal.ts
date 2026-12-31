import { Worker } from 'node:worker_threads';
import { hubSeesActive } from './no-session.js';
import { initRemovalClosure, REMOVAL_CLOSED_REPORTS, REMOVAL_CLOSED_SPAN_MS } from './agent-removal-closure.js';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from './db.js';
export class RemovalError extends Error {
    constructor(message: string, public status = 409) { super(message); }
}
type Row = Record<string, any>;
export interface RemovalTarget {
    handle: string;
    machine: string;
    machineId: number;
    harness: string;
    uuid: string;
    key: string;
    sessionId: string;
}
export interface RemovalPlace {
    name: string;
    count: number | null;
    action: 'remove' | 'keep' | 'blocked';
    reason?: string;
}
type Item = {
    table: string;
    rowid: number;
    hash: string;
};
export type FileItem = {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtime: number;
    shared: boolean;
};
export interface RemovalPlan {
    target: RemovalTarget;
    items: Item[];
    files: FileItem[];
    blockers: string[];
    conversations: {
        id: number;
        from: string;
        to: string;
    }[];
    places: RemovalPlace[];
    token: string;
    version: string;
}
export interface RemovalOptions {
    storageRoots?: string[];
    wiki?: (target: RemovalTarget) => Promise<RemovalPlace[]>;
    onLock?: (ms: number) => void;
    afterStep?: () => void;
    afterJournalStep?: () => void;
    afterFreeze?: () => void;
    requestId?: string;
}
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const volatile = new Set(['status', 'state', 'reason', 'updated_at', 'last_seen', 'checked_at', 'attempted_at', 'busy_seen_at', 'no_session_at', 'expires_at', 'delivered', 'ended_at', 'observed_until', 'submitted_at', 'reported_cycle_id', 'last_up', 'done_at', 'reported_at']);
const recordHash = (table: string, row: Row) => hash(Object.fromEntries(Object.entries(row).filter(([key]) => !volatile.has(key))));
const quote = (x: string) => '"' + x.replaceAll('"', '""') + '"';
const exists = (db: DB, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const version = (db: DB) => `${db.pragma('schema_version', { simple: true })}:${db.pragma('data_version', { simple: true })}:${(db.prepare('SELECT total_changes() n').get() as Row).n}`;
const schema = (db: DB) => (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'agent_removal_%'").all() as Row[])
    .map(r => ({ name: r.name as string, cols: (db.prepare(`PRAGMA table_info(${quote(r.name)})`).all() as Row[]).map(c => c.name as string) }));
const local = (cols: string[], t: RemovalTarget, alias = '') => {
    const c = (x: string) => alias + quote(x);
    const device = cols.includes('machine') ? `${c('machine')}=${sql(t.machine)}` : cols.includes('machine_id') ? `${c('machine_id')}=${t.machineId}` : '1';
    return cols.includes('harness') ? `(${device} AND ${c('harness')}=${sql(t.harness)})` : device;
};
const sql = (x: string) => "'" + x.replaceAll("'", "''") + "'";
const handleCols = new Set(['handle', 'from_handle', 'to_handle', 'sender_handle', 'requester_handle', 'asker_handle', 'owner_handle', 'asker']);
const sessionCols = new Set(['session_uuid', 'session_id', 'session_key', 'session', 'requester_session', 'agent_session_uuid', 'old_session_uuid', 'new_session_uuid']);
const messageCols = new Set(['message_id', 'ledger_message_id', 'note_message_id', 'evidence_message_id', 'result_message_id', 'notice_message_id', 'report_message_id', 'delivered_message_id', 'parent_message_id']);
const owned = new Set(`sessions events assignments classifier_feedback session_tags session_path_evidence session_path_latch conversation_refresh session_normal_endings conversation_messages conversation_aliases conversation_observations session_imports session_runtime runtime_events runtime_wakes wake_requests ledger_agents ledger_messages ledger_cursors ledger_services ledger_channel_members ledger_deliveries ledger_message_requests ledger_inbox_offers ledger_inbox_protocol ledger_slow_reads ledger_mentions ledger_reactions ledger_thread_preferences owner_input_provenance owner_mail_watch owner_agent_views owner_agent_pins owner_agent_notes owner_agent_pin_changes launch_pin_requests launches kills launch_parents launch_work_policy launch_parent_detaches launch_parent_names ledger_agent_rebinds team_launch_briefs managed_room_children managed_cleanup_holds agent_file_notifications agent_file_parts resident_chat_uploads presend_holds presend_checks fleet_checkin_standing fleet_checkin_standing_edits fleet_checkin_retirements idle_lead_nudges idle_lead_minutes idle_lead_optout model_switches fable_fallbacks codex_sign_in_restarts provider_limit_notices loop_leads lead_briefs lead_brief_revisions context_compact_optout context_compacts stray_panes self_wakes owner_run_marks`.split(' '));
const shared = new Set(['ledger_channels', 'ledger_references', 'guidance_revisions', 'guidance_documents', 'team_reporting_changes']);
const names: Record<string, string> = { session_copies: 'Copied conversations on other devices', device_tasks: 'Device task records', device_jobs: 'Scheduled jobs', delegation_obligations: 'Work shared with other agents', for_you_questions: 'Questions asked of the owner', file_transfers: 'File transfers between devices', ledger_messages: 'Messages sent by or addressed to this agent', sessions: 'Session details', events: 'Usage records', launches: 'Launch records', kills: 'Stop records', ledger_agents: 'Agent profile', conversation_messages: 'Archived conversation', conversation_aliases: 'Archived message identities', conversation_observations: 'Archived message copies', agent_file_notifications: 'File deliveries', agent_file_parts: 'Delivered file records', resident_chat_uploads: 'Chat uploads', owner_agent_pins: 'Pinned agent entries', owner_agent_notes: 'Notes about this agent', ledger_cursors: 'Inbox position', ledger_services: 'Registered services', ledger_thread_preferences: 'Followed and muted conversations', ledger_deliveries: 'Message delivery receipts', owner_input_provenance: 'Message input records', session_path_evidence: 'Saved folder observations', runtime_events: 'Runtime history', runtime_wakes: 'Wake history', wake_requests: 'Requested wakes' };
Object.assign(names, {
    session_path_latch: 'Saved privacy decisions', conversation_refresh: 'Requests to refresh saved conversations', session_normal_endings: 'Recorded session endings',
    ledger_inbox_offers: 'Pending inbox deliveries', ledger_inbox_protocol: 'Inbox delivery preferences', ledger_slow_reads: 'Delayed message reads',
    launch_work_policy: 'Launch settings', presend_holds: 'Messages waiting for a check', presend_checks: 'Message checks',
    fleet_checkin_standing: 'Standing duties', fleet_checkin_standing_edits: 'Standing duty changes', fleet_checkin_retirements: 'Retirement records',
    idle_lead_nudges: 'Idle work reminders', idle_lead_minutes: 'Time allowed for idle work', idle_lead_optout: 'Idle work preferences',
    model_switches: 'Changes of model or coding tool', fable_fallbacks: 'Temporary coding tool fallbacks', codex_sign_in_restarts: 'Restarts after sign-in', provider_limit_notices: 'Usage limit notices',
    loop_leads: 'Recurring work leadership', lead_briefs: 'Working briefs', lead_brief_revisions: 'Earlier working briefs', context_compacts: 'Conversation shortening records',
    context_compact_optout: 'Conversation shortening preferences', stray_panes: 'Unclaimed terminal windows', owner_agent_pin_changes: 'Pin and note change history', launch_pin_requests: 'Requests to pin new agents',
    session_imports: 'Imported conversation history', session_tags: 'Project labels on sessions', classifier_feedback: 'Project assignment feedback', assignments: 'Project assignments',
    launch_parents: 'Who launched this agent', launch_parent_detaches: 'Parent changes', launch_parent_names: 'Named launch parents', ledger_agent_rebinds: 'Previous session registrations',
    team_launch_briefs: 'Team launch instructions', managed_room_children: 'Managed terminal placement', managed_cleanup_holds: 'Reasons to keep a terminal open', self_wakes: 'Scheduled self-reminders', owner_run_marks: 'Notices for agents run by the owner'
});
function label(name: string) { return names[name] ?? name.replace(/^(ledger|resident|agent)_/, '').replaceAll('_', ' ').replace(/^./, s => s.toUpperCase()) + ' records'; }
export function removalTarget(db: DB, handle: string): RemovalTarget {
    const a = db.prepare('SELECT a.*,m.id machine_id FROM ledger_agents a JOIN machines m ON m.name=a.machine WHERE a.handle=?').get(handle) as Row | undefined;
    if (!a || a.external || !a.session_uuid || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(a.session_uuid))
        throw new RemovalError('Choose one registered internal agent with an exact session id.', 404);
    if (exists(db, 'resident_profile') && db.prepare('SELECT 1 FROM resident_profile WHERE machine=? AND session_uuid=?').get(a.machine, a.session_uuid))
        throw new RemovalError('The resident assistant cannot be removed here.');
    const key = `${a.harness}:${a.session_uuid}`;
    return { handle, machine: a.machine, machineId: a.machine_id, harness: a.harness, uuid: a.session_uuid, key, sessionId: `${a.machine_id}:${key}` };
}
export function closed(db: DB, t: RemovalTarget): string | null {
    const fresh = (at: unknown) => { const age = typeof at === 'string' ? Date.now() - Date.parse(at) : NaN; return Number.isFinite(age) && age >= -5000 && age <= 90000; };
    const last = db.prepare('SELECT MAX(last_at) at FROM sessions WHERE machine_id=? AND harness=? AND session_uuid=?').get(t.machineId, t.harness, t.uuid) as Row;
    const ended = exists(db, 'session_normal_endings') && db.prepare('SELECT 1 FROM session_normal_endings WHERE machine=? AND harness=? AND session_uuid=?').get(t.machine, t.harness, t.uuid);
    if (last?.at && Date.parse(last.at) >= Date.now() - 10 * 60000)
        return 'This session has recent activity, including activity outside managed panes. Wait until it has stopped.';
    const stopped = db.prepare("SELECT 1 FROM kills WHERE machine=? AND harness=? AND session_uuid=? AND status='done' AND done_at>=COALESCE(?, '') LIMIT 1").get(t.machine, t.harness, t.uuid, last?.at ?? null);
    const alreadyRemoving = exists(db, 'agent_removal_jobs') && db.prepare("SELECT 1 FROM agent_removal_jobs WHERE session_ref=? AND state='removing' AND json_extract(target_json,'$.machine')=?").get(hash(t.uuid), t.machine);
    if (!ended && !stopped && !alreadyRemoving)
        return 'The hub cannot verify that this session ended. A device check is needed before its history can be removed. A historical session without a recorded ending needs separate native-device verification.';
    if (hubSeesActive(db, { machine: t.machine, harness: t.harness, session_uuid: t.uuid }))
        return 'The hub still sees this session as active.';
    const absence = db.prepare('SELECT * FROM agent_removal_absence WHERE machine=? AND harness=? AND session_uuid=?').get(t.machine, t.harness, t.uuid) as Row | undefined;
    if (!absence || absence.reports < REMOVAL_CLOSED_REPORTS || absence.last_report - absence.absent_since < REMOVAL_CLOSED_SPAN_MS || Date.now() - absence.last_report > 90000)
        return 'The device must confirm this session is absent in several consecutive reports before removal.';
    const m = db.prepare('SELECT last_seen FROM machines WHERE id=?').get(t.machineId) as Row;
    if (!fresh(m?.last_seen))
        return 'The device is offline or has not recently confirmed its sessions. Close the agent and bring its device online first.';
    const inv = db.prepare('SELECT panes_json,updated_at FROM tmux_inventory WHERE machine=?').get(t.machine) as Row | undefined;
    if (!inv || !fresh(inv.updated_at))
        return 'The device has not recently confirmed which sessions are open.';
    try {
        if (JSON.parse(inv.panes_json).some((p: Row) => p.session_uuid === t.uuid && !p.dead))
            return 'This agent still has an open pane. Close it before removing it.';
    }
    catch {
        return 'The device session report could not be checked.';
    }
    if (db.prepare('SELECT 1 FROM session_runtime WHERE machine=? AND session_uuid=?').get(t.machine, t.uuid))
        return 'This session is still recorded as open. Wait for its device to confirm it is closed.';
    if (exists(db, 'launches') && db.prepare("SELECT 1 FROM launches WHERE machine=? AND (resume_uuid=? OR resume_session_id=?) AND status IN ('pending','claimed')").get(t.machine, t.uuid, t.sessionId))
        return 'A launch or revival of this session is still queued.';
    return null;
}
function predicate(name: string, cols: string[], t: RemovalTarget, launches: number[], messages: number[], alias = ''): string {
    const c = (x: string) => alias + quote(x), conditions: string[] = [];
    const vals = [t.uuid, t.key, t.sessionId];
    for (const col of cols) {
        if (handleCols.has(col))
            conditions.push(`${c(col)}=${sql(t.handle)}`);
        if (sessionCols.has(col))
            conditions.push(`(${local(cols, t, alias)} AND ${c(col)} IN (${vals.map(sql).join(',')}))`);
        if (col === 'consumer')
            conditions.push(`${c(col)} IN (${sql('session:' + t.uuid)},${sql('handle:' + t.handle)})`);
        if ((messageCols.has(col) || (name === 'ledger_thread_preferences' && col === 'root_id')) && messages.length)
            conditions.push(`${c(col)} IN (SELECT value FROM json_each(${sql(JSON.stringify(messages))}))`);
        if (col === 'launch_id' && launches.length) {
            const subject = cols.includes('child_session_uuid') ? 'child_session_uuid' : cols.includes('session_uuid') ? 'session_uuid' : null;
            conditions.push(`(${c(col)} IN (${launches.join(',')})${subject ? ` AND (${c(subject)} IS NULL OR ${c(subject)}='' OR ${c(subject)}=${sql(t.uuid)})` : ''})`);
        }
    }
    if (name === 'sessions')
        conditions.push(`${c('id')}=${sql(t.sessionId)}`);
    if (name === 'ledger_messages')
        return `${c('from_handle')}=${sql(t.handle)} OR ${c('to_addr')} IN (${sql(t.handle)},${sql('session:' + t.uuid)})`;
    if (name === 'launches')
        return `${local(cols, t, alias)} AND (${c('resume_uuid')}=${sql(t.uuid)} OR ${c('resume_session_id')} IN (${sql(t.uuid)},${sql(t.key)},${sql(t.sessionId)})${launches.length ? ' OR ' + c('id') + ' IN (' + launches.join(',') + ')' : ''})`;
    if (name === 'ledger_services')
        conditions.push(`${c('owner')}=${sql(t.handle)}`);
    const expression = conditions.length ? conditions.map(x => '(' + x + ')').join(' OR ') : '0';
    if (['runtime_events', 'runtime_wakes', 'session_runtime'].includes(name) && cols.includes('session_uuid'))
        return `(${expression}) AND (${c('session_uuid')} IS NULL OR ${c('session_uuid')}='' OR ${c('session_uuid')}=${sql(t.uuid)}) AND ${local(cols, t, alias)}`;
    return expression;
}
const discoveryQueues = new WeakMap<DB, Promise<unknown>>();
export async function planAgentRemoval(db: DB, target: RemovalTarget, options: RemovalOptions = {}): Promise<RemovalPlan> {
    if (db.inTransaction)
        throw new RemovalError('Removal discovery must run outside a write transaction.');
    if (!db.name || db.name === ':memory:')
        return readRemovalPlan(db, target, options, false);
    const previous = discoveryQueues.get(db) ?? Promise.resolve();
    const work = previous.catch(() => { }).then(async () => {
        const wikiPlaces = options.wiki ? await options.wiki(target) : undefined;
        return new Promise<RemovalPlan>((resolve, reject) => {
            const worker = new Worker(new URL('./agent-removal-worker.js', import.meta.url), { workerData: { file: db.name, target, storageRoots: options.storageRoots ?? [], wikiPlaces }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
            let plan: RemovalPlan | undefined, finished = false;
            const timeout = setTimeout(() => { void worker.terminate(); reject(new RemovalError('The preview exceeded its time budget. No stored data was changed.', 503)); }, 180000);
            const end = () => { finished = true; clearTimeout(timeout); };
            worker.on('message', async (message) => {
                if (message.kind === 'header')
                    plan = message.plan;
                else if (message.kind === 'items' && plan) {
                    plan.items.push(...message.items);
                    await yieldLoop();
                    worker.postMessage('next');
                }
                else if (message.kind === 'done' && plan) {
                    end();
                    resolve(plan);
                }
                else if (message.kind === 'error') {
                    end();
                    reject(new RemovalError(message.error, message.status));
                }
            });
            worker.on('error', () => { end(); reject(new RemovalError('The preview worker stopped. No stored data was changed.', 503)); });
            worker.on('exit', () => {
                if (!finished) {
                    end();
                    reject(new RemovalError('The preview worker stopped before completing. No stored data was changed.', 503));
                }
            });
        });
    });
    discoveryQueues.set(db, work);
    try {
        return await work;
    }
    finally {
        if (discoveryQueues.get(db) === work)
            discoveryQueues.delete(db);
    }
}
export async function readRemovalPlan(db: DB, target: RemovalTarget, options: RemovalOptions, snapshot: boolean): Promise<RemovalPlan> {
    if (db.inTransaction && !snapshot)
        throw new RemovalError('Removal preview must run outside a write transaction.');
    const startVersion = version(db), tables = schema(db), blockers: string[] = [], items: Item[] = [], places: RemovalPlace[] = [];
    const isClosed = closed(db, target);
    if (isClosed)
        blockers.push(isClosed);
    if (exists(db, 'ledger_agent_rebinds') && db.prepare('SELECT 1 FROM ledger_agent_rebinds WHERE handle=? AND (old_session_uuid<>? OR new_session_uuid<>?) LIMIT 1').get(target.handle, target.uuid, target.uuid))
        blockers.push('This agent name has an earlier or another session. Its messages cannot be assigned to just this session; resolve that history before removal.');
    const aliases = db.prepare('SELECT handle FROM ledger_agents WHERE machine=? AND session_uuid=? AND handle<>?').all(target.machine, target.uuid, target.handle) as Row[];
    if ((db.prepare('SELECT 1 FROM ledger_agents WHERE session_uuid=? AND machine<>?').get(target.uuid, target.machine)))
        blockers.push('This session id is also registered on another device. Resolve the shared identity before removing it.');
    if (aliases.length)
        blockers.push('Another agent uses this exact session. Resolve its identity before removing anything.');
    const messages = (db.prepare(`SELECT id FROM ledger_messages WHERE ${predicate('ledger_messages', [], target, [], [])}`).all() as Row[]).map(r => r.id as number);
    const conversations: RemovalPlan['conversations'] = [];
    if (messages.length) {
        const json = JSON.stringify(messages);
        for (const r of db.prepare(`SELECT id,from_handle,to_addr FROM ledger_messages WHERE (reply_to IN (SELECT value FROM json_each(?)) OR root_id IN (SELECT value FROM json_each(?))) AND NOT (from_handle=? OR to_addr IN (?,?))`).all(json, json, target.handle, target.handle, 'session:' + target.uuid) as Row[])
            conversations.push({ id: r.id, from: r.from_handle, to: r.to_addr });
        await yieldLoop();
    }
    if (conversations.length)
        blockers.push('Other people’s conversations depend on these messages. Keep the agent until those conversations are resolved.');
    const launchIds = new Set<number>();
    for (const table of ['launch_parents', 'runtime_events', 'runtime_wakes', 'managed_room_children'])
        if (exists(db, table)) {
            const cols = tables.find(x => x.name === table)!.cols, col = cols.includes('child_session_uuid') ? 'child_session_uuid' : 'session_uuid';
            for (const r of db.prepare(`SELECT launch_id FROM ${quote(table)} WHERE ${quote(col)}=? AND ${local(cols, target)}`).all(target.uuid) as Row[])
                if (r.launch_id)
                    launchIds.add(r.launch_id);
        }
    const launches = [...launchIds];
    for (const id of launches) {
        if (!db.prepare('SELECT 1 FROM launches WHERE id=?').get(id))
            continue;
        for (const table of ['runtime_events', 'runtime_wakes', 'launch_parents', 'managed_room_children']) {
            const meta = tables.find(t => t.name === table);
            if (!meta)
                continue;
            const subject = meta.cols.includes('child_session_uuid') ? 'child_session_uuid' : 'session_uuid';
            if (db.prepare(`SELECT 1 FROM ${quote(table)} WHERE launch_id=? AND ${quote(subject)} IS NOT NULL AND ${quote(subject)}!='' AND ${quote(subject)}!=? LIMIT 1`).get(id, target.uuid))
                blockers.push('A launch record is shared with another session. Keep it until that shared launch is resolved.');
        }
    }
    const selected = new Map<string, Map<number, Row>>();
    for (const { name, cols } of tables) {
        if (['ignored_sessions', 'ignored_files', 'tmux_inventory'].includes(name))
            continue;
        const rows = db.prepare(`SELECT rowid AS __rowid,* FROM ${quote(name)} WHERE ${predicate(name, cols, target, launches, messages)}`).all() as Row[];
        const exactValues = [target.handle, target.uuid, target.key, target.sessionId, 'session:' + target.uuid, 'handle:' + target.handle];
        if (!owned.has(name)) {
            const seen = new Set(rows.map(r => r.__rowid));
            for (const r of db.prepare(`SELECT rowid AS __rowid,* FROM ${quote(name)} WHERE ${cols.map(c => `${quote(c)} IN (${exactValues.map(sql).join(',')})`).join(' OR ')}`).all() as Row[])
                if (!seen.has(r.__rowid)) {
                    rows.push(r);
                    seen.add(r.__rowid);
                }
        }
        const uncoveredCols = cols.filter(c => /handle$|(?:^|_)uuid$|session_key$|session$|session_id$|^asker$|^owner$|^consumer$|^requested_by$|^actor$/.test(c));
        if (uncoveredCols.length) {
            const extra = db.prepare(`SELECT rowid AS __rowid,* FROM ${quote(name)} WHERE (${uncoveredCols.map(c => `${quote(c)} IN (${exactValues.map(sql).join(',')})`).join(' OR ')}) AND ${local(cols, target)}`).all() as Row[];
            const seen = new Set(rows.map(r => r.__rowid));
            for (const r of extra)
                if (!seen.has(r.__rowid)) {
                    places.push({ name: label(name), count: 1, action: shared.has(name) ? 'keep' : 'blocked', reason: 'A reference outside the reviewed ownership rule must be kept.' });
                    if (!shared.has(name))
                        blockers.push(`An additional relationship in ${label(name).toLowerCase()} needs review.`);
                }
        }
        const indirect = cols.filter(c => (/message_id$|^reply_to$|^root_id$/.test(c) && !messageCols.has(c) && !(name === 'ledger_messages' && ['root_id', 'reply_to'].includes(c)) && !(name === 'ledger_thread_preferences' && c === 'root_id')) || (/launch_id$/.test(c) && c !== 'launch_id'));
        const seenRows = new Set(rows.map(r => r.__rowid));
        for (const col of indirect) {
            const values = /launch_id$/.test(col) ? launches : messages;
            if (!values.length)
                continue;
            const extras = db.prepare(`SELECT rowid n FROM ${quote(name)} WHERE ${quote(col)} IN (SELECT value FROM json_each(?))`).all(JSON.stringify(values)) as Row[];
            const count = extras.filter(r => !seenRows.has(r.n)).length;
            if (count) {
                places.push({ name: label(name), count, action: 'blocked', reason: 'Another record links to this session and has no reviewed ownership rule.' });
                blockers.push(`A linked relationship in ${label(name).toLowerCase()} needs review.`);
            }
        }
        const wanted = new Map<number, Row>();
        selected.set(name, wanted);
        for (const row of rows)
            wanted.set(row.__rowid, row);
        if (rows.length && !owned.has(name)) {
            places.push({ name: label(name), count: rows.length, action: shared.has(name) ? 'keep' : 'blocked', reason: shared.has(name) ? 'Shared work keeps its history and authorship.' : 'This kind of saved record needs a reviewed removal rule.' });
            if (!shared.has(name))
                blockers.push(`Removal is not yet safe for ${label(name).toLowerCase()}.`);
            wanted.clear();
        }
        await yieldLoop();
    }
    const links: [
        string,
        string,
        string,
        string
    ][] = [['agent_file_parts', 'notification_id', 'agent_file_notifications', 'id'], ['conversation_observations', 'message_sequence', 'conversation_messages', 'sequence']];
    for (const { name } of tables)
        for (const fk of db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Row[])
            if (fk.to)
                links.push([name, fk.from, fk.table, fk.to]);
    for (let pass = 0; pass < tables.length; pass++) {
        let changed = false;
        for (const [child, col, parent, pcol] of links) {
            const parents = selected.get(parent);
            if (!parents?.size)
                continue;
            const values = [...new Set([...parents.values()].map(r => r[pcol]).filter(v => v !== null && v !== undefined))];
            if (!values.length || !exists(db, child))
                continue;
            const rows = db.prepare(`SELECT rowid AS __rowid,* FROM ${quote(child)} WHERE ${quote(col)} IN (SELECT value FROM json_each(?))`).all(JSON.stringify(values)) as Row[];
            const dest = selected.get(child)!;
            for (const r of rows)
                if (!dest.has(r.__rowid)) {
                    if (!owned.has(child)) {
                        blockers.push(`Linked ${label(child).toLowerCase()} must be resolved first.`);
                        continue;
                    }
                    dest.set(r.__rowid, r);
                    changed = true;
                }
            await yieldLoop();
        }
        if (!changed)
            break;
    }
    for (const table of ['launches', 'kills'])
        for (const r of selected.get(table)?.values() ?? [])
            if (['pending', 'claimed'].includes(r.status))
                blockers.push('A launch or stop operation for this session is still in progress. Wait for its device receipt.');
    const identityKeys = /handle$|session_?uuid$|session_?key$|session_?id$|^session$/i;
    const identityValues = new Set([target.handle, target.uuid, target.key, target.sessionId]);
    const referencesIdentity = (v: any): boolean => v && typeof v === 'object' && Object.entries(v).some(([key, value]) => identityKeys.test(key) && typeof value === 'string' && identityValues.has(value) || value && typeof value === 'object' && referencesIdentity(value));
    for (const meta of tables) {
        const columns = meta.cols.filter(c => c.endsWith('_json') || ['payload', 'record', 'state_json'].includes(c));
        for (const col of columns) {
            const rows = db.prepare(`SELECT rowid n,${quote(col)} data FROM ${quote(meta.name)} WHERE instr(${quote(col)},?)>0 OR instr(${quote(col)},?)>0`).all(target.uuid, target.handle) as Row[];
            let count = 0;
            for (const r of rows) {
                if (selected.get(meta.name)?.has(r.n))
                    continue;
                try {
                    if (referencesIdentity(JSON.parse(r.data)))
                        count++;
                }
                catch { }
            }
            if (count) {
                places.push({ name: label(meta.name), count, action: shared.has(meta.name) ? 'keep' : 'blocked', reason: 'A saved structured reference belongs to other work or needs an explicit removal rule.' });
                if (!shared.has(meta.name))
                    blockers.push(`A structured reference in ${label(meta.name).toLowerCase()} needs review.`);
            }
        }
        await yieldLoop();
    }
    for (const table of ['launch_parents', 'launch_parent_names'])
        for (const r of selected.get(table)?.values() ?? [])
            if (!launchIds.has(r.launch_id) && r.session_uuid === target.uuid)
                blockers.push('Another agent’s launch names this agent as its parent. Keep that relationship until it is resolved.');
    const files: FileItem[] = [];
    const fileRefs = new Map<string, {
        table: string;
        rowid: number;
    }[]>();
    for (const meta of tables) {
        const columns = meta.cols.filter(c => c === 'path' || c.endsWith('_path'));
        for (const col of columns)
            for (const r of db.prepare(`SELECT rowid AS n,${quote(col)} AS file FROM ${quote(meta.name)} WHERE ${quote(col)} IS NOT NULL`).all() as Row[]) {
                if (typeof r.file !== 'string' || !path.isAbsolute(r.file))
                    continue;
                try {
                    const canonical = fs.realpathSync(r.file);
                    const refs = fileRefs.get(canonical) ?? [];
                    refs.push({ table: meta.name, rowid: r.n });
                    fileRefs.set(canonical, refs);
                }
                catch { }
            }
        await yieldLoop();
    }
    for (const [table, rows] of selected) {
        for (const r of rows.values()) {
            items.push({ table, rowid: r.__rowid, hash: recordHash(table, r) });
            if (['agent_file_parts', 'resident_chat_uploads'].includes(table) && typeof r.path === 'string') {
                let stat: fs.Stats;
                try {
                    stat = fs.lstatSync(r.path);
                }
                catch (e: any) {
                    if (e.code === 'ENOENT')
                        continue;
                    throw e;
                }
                const canonical = fs.realpathSync(r.path);
                const isShared = (fileRefs.get(canonical) ?? []).some(ref => !selected.get(ref.table)?.has(ref.rowid));
                const roots = options.storageRoots ?? [];
                const allowed = stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && roots.some(root => {
                    try {
                        const real = fs.realpathSync(root), file = fs.realpathSync(r.path);
                        return file.startsWith(real + path.sep) && file === path.resolve(r.path);
                    }
                    catch {
                        return false;
                    }
                });
                if (!allowed && !isShared)
                    blockers.push('A file is outside the verified hub storage or has an unsafe filesystem link. It will not be removed.');
                files.push({ path: r.path, dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeMs, shared: isShared });
            }
        }
        if (rows.size)
            places.push({ name: label(table), count: rows.size, action: 'remove' });
    }
    const order: string[] = [], visiting = new Set<string>(), visited = new Set<string>();
    const visit = (table: string) => {
        if (visited.has(table))
            return;
        if (visiting.has(table)) {
            blockers.push('Saved records form a dependency cycle. Nothing can be removed safely yet.');
            return;
        }
        visiting.add(table);
        for (const [child, , parent] of links)
            if (parent === table && child !== table && selected.get(child)?.size)
                visit(child);
        visiting.delete(table);
        visited.add(table);
        order.push(table);
    };
    for (const table of selected.keys())
        visit(table);
    items.sort((a, b) => order.indexOf(a.table) - order.indexOf(b.table) || a.rowid - b.rowid);
    const incoming = db.prepare("SELECT SUM(from_handle=?) own,SUM(from_handle='human' AND to_addr IN (?,?)) owner,SUM(from_handle NOT IN (?,'human') AND to_addr IN (?,?)) peers FROM ledger_messages WHERE from_handle=? OR to_addr IN (?,?)").get(target.handle, target.handle, 'session:' + target.uuid, target.handle, target.handle, 'session:' + target.uuid, target.handle, target.handle, 'session:' + target.uuid) as Row;
    places.push({ name: 'Messages written by this agent', count: incoming.own ?? 0, action: 'remove' }, { name: 'Messages from the owner to this agent', count: incoming.owner ?? 0, action: 'remove' }, { name: 'Messages from other agents to this agent', count: incoming.peers ?? 0, action: 'remove' });
    const references = (db.prepare('SELECT count(*) n FROM ledger_messages WHERE from_handle<>? AND to_addr NOT IN (?,?) AND instr(body,?)>0').get(target.handle, target.handle, 'session:' + target.uuid, target.handle) as Row).n;
    const uniqueFiles = [...new Map(files.map(f => [f.path, f])).values()];
    places.push({ name: 'Other people’s messages mentioning this agent', count: references, action: 'keep', reason: 'Their own words stay.' });
    places.push({ name: 'Files stored by the hub', count: uniqueFiles.filter(f => !f.shared).length, action: 'remove' }, { name: 'Shared files', count: uniqueFiles.filter(f => f.shared).length, action: 'keep', reason: 'Another saved record uses the exact same file.' });
    if (options.wiki)
        places.push(...await options.wiki(target));
    else
        places.push({ name: 'Wiki pages', count: null, action: 'keep', reason: 'Wiki inventory is unavailable. No wiki pages will be removed.' });
    const indexed = exists(db, 'ledger_messages_fts') ? (db.prepare('SELECT count(*) n FROM ledger_messages_fts WHERE rowid IN (SELECT value FROM json_each(?))').get(JSON.stringify(messages)) as Row).n : 0;
    if (indexed && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='ledger_messages_fts_delete'").get())
        blockers.push('The message search cleanup trigger is missing. Repair search before removal.');
    places.push({ name: 'Search entries', count: indexed, action: 'remove', reason: 'Message search entries follow the deleted messages.' }, { name: 'Native conversation on its device', count: 1, action: 'keep', reason: 'Requires a separate yes for this exact session; hub removal does not erase it.' }, { name: 'Automatic hub backups', count: null, action: 'keep', reason: 'The newest five complete backup sets stay until normal rotation. There is no fixed expiry date.' }, { name: 'Other device backups and encrypted off-site copies', count: null, action: 'keep', reason: 'If configured, these remain under their own retention rules; the hub cannot erase or verify them.' }, { name: 'Offline devices', count: null, action: 'keep', reason: 'Copies on offline devices cannot be checked or removed from here.' }, { name: 'Database free space and transaction logs', count: null, action: 'keep', reason: 'Removing rows is not secure erasure of old storage pages or earlier snapshots.' });
    for (const required of ['Messages sent by or addressed to this agent', 'Archived conversation', 'Launch records', 'Session details', 'Files stored by the hub'])
        if (!places.some(p => p.name === required))
            places.push({ name: required, count: 0, action: 'remove' });
    const stable = version(db) === startVersion;
    if (!stable)
        blockers.push('Saved data changed during the preview. Refresh the preview before removing anything.');
    const plan = { target, items, files: uniqueFiles, blockers: [...new Set(blockers)], conversations: [...new Map(conversations.map(c => [c.id, c])).values()], places, token: '', version: version(db) };
    plan.token = hash({ target, items, files, places });
    return plan;
}
export function initAgentRemoval(db: DB) {
    initRemovalClosure(db);
    db.exec(`CREATE TABLE IF NOT EXISTS agent_removal_jobs(id TEXT PRIMARY KEY, target_json TEXT, session_ref TEXT, state TEXT NOT NULL, receipt_json TEXT, files_json TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE IF NOT EXISTS agent_removal_items(job_id TEXT NOT NULL REFERENCES agent_removal_jobs(id), table_name TEXT NOT NULL, row_id INTEGER NOT NULL, fingerprint TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(job_id,table_name,row_id));
    CREATE TABLE IF NOT EXISTS agent_removal_pauses(job_id TEXT PRIMARY KEY REFERENCES agent_removal_jobs(id),reason TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS agent_removal_item_ref ON agent_removal_items(table_name,row_id);
    CREATE UNIQUE INDEX IF NOT EXISTS agent_removal_active_session ON agent_removal_jobs(session_ref) WHERE state IN ('preparing','verifying','removing');
    CREATE TRIGGER IF NOT EXISTS agent_removal_reply_insert BEFORE INSERT ON ledger_messages WHEN EXISTS(SELECT 1 FROM agent_removal_items i JOIN agent_removal_jobs j ON j.id=i.job_id WHERE j.state IN ('verifying','removing') AND i.table_name='ledger_messages' AND i.row_id IN (NEW.reply_to,NEW.root_id)) BEGIN SELECT RAISE(ABORT,'A conversation is being removed; refresh before replying.'); END;
    CREATE TRIGGER IF NOT EXISTS agent_removal_reply_update BEFORE UPDATE ON ledger_messages WHEN EXISTS(SELECT 1 FROM agent_removal_items i JOIN agent_removal_jobs j ON j.id=i.job_id WHERE j.state IN ('verifying','removing') AND i.table_name='ledger_messages' AND i.row_id IN (NEW.reply_to,NEW.root_id)) BEGIN SELECT RAISE(ABORT,'A conversation is being removed; refresh before replying.'); END;`);
}
async function installRemovalFences(db: DB, options: RemovalOptions) {
    const stub: RemovalTarget = { handle: 'REMOVAL_HANDLE', machine: 'REMOVAL_MACHINE', machineId: -424242, harness: 'REMOVAL_HARNESS', uuid: 'REMOVAL_UUID', key: 'REMOVAL_KEY', sessionId: 'REMOVAL_SESSION_ID' };
    const value = (key: string) => `json_extract(j.target_json,'$.${key}')`;
    const dynamic = (expression: string) => {
        for (const [key, v] of Object.entries(stub).filter(([k]) => k !== 'machineId'))
            expression = expression.replaceAll(sql(v as string), value(key));
        expression = expression.replaceAll(sql('session:' + stub.uuid), `('session:'||${value('uuid')})`).replaceAll(sql('handle:' + stub.handle), `('handle:'||${value('handle')})`);
        return expression.replaceAll('-424242', value('machineId'));
    };
    for (const { name, cols } of schema(db)) {
        if (['ignored_sessions', 'ignored_files', 'tmux_inventory'].includes(name))
            continue;
        const extra = cols.filter(c => !owned.has(name) || /handle$|(?:^|_)uuid$|session_key$|session$|session_id$|^asker$|^owner$|^consumer$|^requested_by$|^actor$/.test(c))
            .map(c => `NEW.${quote(c)} IN (${[stub.handle, stub.uuid, stub.key, stub.sessionId, 'session:' + stub.uuid, 'handle:' + stub.handle].map(sql).join(',')})`);
        const bindings = cols.filter(c => c.endsWith('_json') || ['payload', 'record'].includes(c)).map(c => `(json_valid(NEW.${quote(c)}) AND EXISTS(SELECT 1 FROM json_tree(NEW.${quote(c)}) jt WHERE typeof(jt.value)='text' AND jt.value IN (${[stub.handle, stub.uuid, stub.key, stub.sessionId].map(sql).join(',')}) AND (lower(jt.key) LIKE '%handle' OR lower(replace(jt.key,'_','')) IN ('session','sessionuuid','sessionid','sessionkey'))))`);
        const direct = dynamic([predicate(name, cols, stub, [], [], 'NEW.'), ...extra, ...bindings].map(x => '(' + x + ')').join(' OR '));
        const refs = cols.filter(c => /message_id$/.test(c) || (name === 'ledger_messages' && ['reply_to', 'root_id'].includes(c)))
            .map(c => `EXISTS(SELECT 1 FROM agent_removal_items mi WHERE mi.job_id=j.id AND mi.table_name='ledger_messages' AND mi.row_id=NEW.${quote(c)})`);
        const launchRefs = cols.filter(c => /launch_id$/.test(c)).map(c => `EXISTS(SELECT 1 FROM agent_removal_items li WHERE li.job_id=j.id AND li.table_name='launches' AND li.row_id=NEW.${quote(c)})`);
        const fileRefs = cols.filter(c => c === 'path' || c.endsWith('_path')).map(c => `EXISTS(SELECT 1 FROM json_each(j.files_json) f WHERE json_extract(f.value,'$.shared')=0 AND NEW.${quote(c)}=json_extract(f.value,'$.path'))`);
        const condition = [direct, ...refs, ...launchRefs, ...fileRefs].map(x => '(' + x + ')').join(' OR ');
        const tag = hash([name, cols, 'v3-file-reference-fences']).slice(0, 16);
        locked(db, options, () => {
            for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? AND name LIKE 'agent_removal_fence_%'").all(name) as Row[])
                if (!r.name.startsWith('agent_removal_fence_' + tag + '_'))
                    db.exec(`DROP TRIGGER ${quote(r.name)}`);
            for (const action of ['INSERT', 'UPDATE']) {
                const changed = action === 'UPDATE' ? ` OR EXISTS(SELECT 1 FROM agent_removal_items ri WHERE ri.job_id=j.id AND ri.table_name=${sql(name)} AND ri.row_id=OLD.rowid AND ri.done=0)` : '';
                db.exec(`CREATE TRIGGER IF NOT EXISTS agent_removal_fence_${tag}_${action} BEFORE ${action}${action === 'UPDATE' ? ' OF ' + cols.filter(c => !volatile.has(c)).map(quote).join(',') : ''} ON ${quote(name)} WHEN EXISTS(SELECT 1 FROM agent_removal_jobs j WHERE j.state IN ('verifying','removing') AND ((${condition})${changed})) BEGIN SELECT RAISE(ABORT,'This agent is being removed. Refresh before changing its records.'); END;`);
            }
        });
        await yieldLoop();
    }
}
async function clearRemovalItems(db: DB, id: string, options: RemovalOptions) {
    while (true) {
        const rows = db.prepare('SELECT rowid n FROM agent_removal_items WHERE job_id=? LIMIT 100').all(id) as Row[];
        if (!rows.length)
            break;
        locked(db, options, () => {
            for (const r of rows)
                db.prepare('DELETE FROM agent_removal_items WHERE rowid=?').run(r.n);
        });
        await yieldLoop();
    }
}
function locked<T>(db: DB, options: RemovalOptions, work: () => T): T {
    const start = performance.now();
    try {
        return db.transaction(work).immediate();
    }
    finally {
        options.onLock?.(performance.now() - start);
    }
}
export async function beginAgentRemoval(db: DB, plan: RemovalPlan, confirmSession: string, options: RemovalOptions = {}): Promise<string> {
    if (plan.blockers.length)
        throw new RemovalError(plan.blockers.join(' '));
    if (confirmSession !== plan.target.uuid)
        throw new RemovalError('Confirm the exact session id shown in the preview.', 400);
    const id = options.requestId ?? randomUUID();
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
        throw new RemovalError('Use a saved request UUID.', 400);
    return withJobLock(db, id, async () => {
        const wasIgnored = !!db.prepare('SELECT 1 FROM ignored_sessions WHERE machine=? AND session_key=?').get(plan.target.machine, plan.target.key);
        const preparation = { was_ignored: wasIgnored, preview_token: plan.token, planned: plan.places.filter(p => p.action === 'remove'), left: plan.places.filter(p => p.action !== 'remove') };
        const stopped = closed(db, plan.target), before = version(db);
        locked(db, options, () => {
            if (stopped || version(db) !== before)
                throw new RemovalError('The session is no longer confirmed closed. Preview again.');
            db.prepare('INSERT OR IGNORE INTO ignored_sessions(machine,session_key,session_uuid)VALUES(?,?,?)').run(plan.target.machine, plan.target.key, plan.target.uuid);
            db.prepare("INSERT INTO agent_removal_jobs(id,target_json,session_ref,state,files_json,receipt_json) VALUES (?,?,?,'preparing',?,?)")
                .run(id, JSON.stringify(plan.target), hash(plan.target.uuid), JSON.stringify(plan.files), JSON.stringify(preparation));
        });
        await finishPreparation(db, id, options);
        return id;
    });
}
async function cancelPreparation(db: DB, id: string, options: RemovalOptions): Promise<never> {
    const job = db.prepare('SELECT target_json,receipt_json FROM agent_removal_jobs WHERE id=?').get(id) as Row;
    const target = JSON.parse(job.target_json) as RemovalTarget, preparation = JSON.parse(job.receipt_json);
    locked(db, options, () => {
        if (!preparation.was_ignored)
            db.prepare('DELETE FROM ignored_sessions WHERE machine=? AND session_key=?').run(target.machine, target.key);
        db.prepare("UPDATE agent_removal_jobs SET state='cancelled',target_json=NULL,files_json=NULL,receipt_json=? WHERE id=?")
            .run(JSON.stringify({ complete: false, removed: [], reason: 'The preview changed before deletion. No agent records were removed.' }), id);
    });
    await clearRemovalItems(db, id, options);
    throw new RemovalError('The preview changed while preparing removal. No agent records were removed. Read a fresh preview.');
}
async function finishPreparation(db: DB, id: string, options: RemovalOptions) {
    const job = db.prepare('SELECT * FROM agent_removal_jobs WHERE id=?').get(id) as Row;
    const target = JSON.parse(job.target_json) as RemovalTarget, preparation = JSON.parse(job.receipt_json);
    if (job.state === 'preparing') {
        await clearRemovalItems(db, id, options);
        const plan = await planAgentRemoval(db, target, options);
        if (plan.token !== preparation.preview_token || plan.blockers.length)
            return cancelPreparation(db, id, options);
        const insert = db.prepare('INSERT INTO agent_removal_items(job_id,table_name,row_id,fingerprint) VALUES (?,?,?,?)');
        for (let offset = 0; offset < plan.items.length; offset += 100) {
            locked(db, options, () => {
                for (const item of plan.items.slice(offset, offset + 100))
                    insert.run(id, item.table, item.rowid, item.hash);
            });
            options.afterJournalStep?.();
            await yieldLoop();
        }
        const wakeRows = plan.items.filter(i => i.table === 'wake_requests');
        for (let offset = 0; offset < wakeRows.length; offset += 50) {
            locked(db, options, () => {
                for (const item of wakeRows.slice(offset, offset + 50))
                    db.prepare("UPDATE wake_requests SET status=CASE WHEN status='attempting' THEN 'unconfirmed' ELSE 'unavailable' END,reason='changed',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE rowid=? AND status IN ('pending','attempting')").run(item.rowid);
            });
            await yieldLoop();
        }
        await installRemovalFences(db, options);
        let current: RemovalTarget;
        try {
            current = removalTarget(db, target.handle);
        }
        catch {
            return cancelPreparation(db, id, options);
        }
        if (hash(current) !== hash(target))
            return cancelPreparation(db, id, options);
        const readyVersion = version(db), readyClosed = closed(db, target);
        if (readyClosed)
            return cancelPreparation(db, id, options);
        locked(db, options, () => {
            if (version(db) !== readyVersion)
                throw new RemovalError('The device report changed. Resume the saved removal.');
            db.prepare("UPDATE agent_removal_jobs SET state='verifying' WHERE id=?").run(id);
        });
    }
    options.afterFreeze?.();
    const checked = await planAgentRemoval(db, target, options);
    if (checked.token !== preparation.preview_token || checked.blockers.length)
        return cancelPreparation(db, id, options);
    locked(db, options, () => {
        db.prepare('INSERT OR IGNORE INTO ignored_sessions(machine,session_key,session_uuid) VALUES (?,?,?)').run(target.machine, target.key, target.uuid);
        db.prepare("UPDATE agent_removal_jobs SET state='removing',receipt_json=? WHERE id=?").run(JSON.stringify({ planned: preparation.planned, left: preparation.left }), id);
    });
}
const running = new WeakMap<DB, Map<string, Promise<any>>>();
async function withJobLock<T>(db: DB, id: string, work: () => Promise<T>): Promise<T> {
    let jobs = running.get(db);
    if (!jobs) {
        jobs = new Map();
        running.set(db, jobs);
    }
    const prior = jobs.get(id), next = (prior ? prior.catch(() => { }) : Promise.resolve()).then(work);
    jobs.set(id, next);
    try {
        return await next;
    }
    finally {
        if (jobs.get(id) === next)
            jobs.delete(id);
    }
}
export function runAgentRemoval(db: DB, id: string, options: RemovalOptions = {}) {
    return withJobLock(db, id, () => executeAgentRemoval(db, id, options));
}
const recoveryTimers = new WeakMap<DB, ReturnType<typeof setInterval>>();
export function startRemovalRecovery(db: DB, options: RemovalOptions = {}) {
    if (recoveryTimers.has(db))
        clearInterval(recoveryTimers.get(db));
    const note = () => {
        try {
            console.error('earmark: automatic agent removal paused; its saved job remains available.');
        }
        catch { }
    };
    const pass = () => {
        try {
            if (!db.open) {
                clearInterval(recoveryTimers.get(db));
                recoveryTimers.delete(db);
                return;
            }
            for (const row of db.prepare("SELECT id FROM agent_removal_jobs WHERE state IN ('preparing','verifying','removing')").all() as Row[]) {
                if (running.get(db)?.has(row.id))
                    continue;
                void runAgentRemoval(db, row.id, options).catch(error => {
                    try {
                        if (db.open)
                            db.prepare('INSERT INTO agent_removal_pauses(job_id,reason)VALUES(?,?) ON CONFLICT(job_id)DO UPDATE SET reason=excluded.reason').run(row.id, error instanceof RemovalError ? error.message : 'The automatic attempt paused. Resume to check its status.');
                    }
                    catch {
                        note();
                    }
                });
            }
        }
        catch {
            note();
        }
    };
    const timer = setInterval(pass, 10000);
    timer.unref();
    recoveryTimers.set(db, timer);
    setImmediate(pass);
}
async function executeAgentRemoval(db: DB, id: string, options: RemovalOptions = {}) {
    let job = db.prepare('SELECT * FROM agent_removal_jobs WHERE id=?').get(id) as Row | undefined;
    if (!job)
        throw new RemovalError('No removal receipt has that id.', 404);
    if (job.state === 'complete')
        return JSON.parse(job.receipt_json);
    if (['preparing', 'verifying'].includes(job.state)) {
        await finishPreparation(db, id, options);
        job = db.prepare('SELECT * FROM agent_removal_jobs WHERE id=?').get(id) as Row;
    }
    if (job.state !== 'removing')
        throw new RemovalError('This removal was cancelled before deleting anything. Read a fresh preview.');
    db.prepare('DELETE FROM agent_removal_pauses WHERE job_id=?').run(id);
    const target = JSON.parse(job.target_json) as RemovalTarget;
    const open = closed(db, target);
    if (open)
        throw new RemovalError(open);
    const pending = db.prepare('SELECT table_name,row_id,fingerprint FROM agent_removal_items WHERE job_id=? AND done=0 ORDER BY rowid').all(id) as Row[];
    for (let offset = 0; offset < pending.length; offset += 50) {
        const stillOpen = closed(db, target);
        if (stillOpen)
            throw new RemovalError(stillOpen);
        const batch = pending.slice(offset, offset + 50), before = version(db);
        for (const i of batch) {
            const r = db.prepare(`SELECT rowid AS __rowid,* FROM ${quote(i.table_name)} WHERE rowid=?`).get(i.row_id);
            if (r && recordHash(i.table_name, r) !== i.fingerprint)
                throw new RemovalError('A saved record changed after the preview. Removal is paused to protect it.');
        }
        locked(db, options, () => {
            if (version(db) !== before)
                throw new RemovalError('A record changed. Resume after checking the preview.');
            for (const i of batch) {
                db.prepare(`DELETE FROM ${quote(i.table_name)} WHERE rowid=?`).run(i.row_id);
                db.prepare('UPDATE agent_removal_items SET done=1 WHERE job_id=? AND table_name=? AND row_id=?').run(id, i.table_name, i.row_id);
            }
        });
        options.afterStep?.();
        await yieldLoop();
    }
    const files = JSON.parse(job.files_json ?? '[]') as FileItem[];
    const keptFiles = await removeHubFiles(db, files);
    if (db.prepare('SELECT 1 FROM agent_removal_items WHERE job_id=? AND done=0 LIMIT 1').get(id))
        throw new RemovalError('A saved record remains. Removal is incomplete.');
    const left = await planAgentRemoval(db, target, options);
    if (left.items.length || left.blockers.length)
        throw new RemovalError('The final check found saved records or an unverified device state. Removal is incomplete.');
    const planned = JSON.parse(job.receipt_json);
    const removed = planned.planned.map((place: RemovalPlace) => place.name === 'Files stored by the hub' ? { ...place, count: Math.max(0, (place.count ?? 0) - keptFiles.length) } : place);
    const receipt = { removed, left: [...planned.left, ...keptFiles], complete: true, receipt_id: id };
    locked(db, options, () => { db.prepare("UPDATE agent_removal_jobs SET target_json=NULL,files_json=NULL,state='complete',receipt_json=? WHERE id=?").run(JSON.stringify(receipt), id); });
    await clearRemovalItems(db, id, options);
    return receipt;
}
async function removeHubFiles(db: DB, files: FileItem[]): Promise<RemovalPlace[]> {
    if (!files.some(f => !f.shared))
        return [];
    if (db.name === ':memory:')
        return readAndRemoveHubFiles(db, files);
    return new Promise((resolve, reject) => {
        let finished = false;
        const worker = new Worker(new URL('./agent-removal-worker.js', import.meta.url), { workerData: { file: db.name, action: 'files', files }, resourceLimits: { maxOldGenerationSizeMb: 512 } });
        const timeout = setTimeout(() => { void worker.terminate(); reject(new RemovalError('File verification paused. Resume the saved removal.')); }, 180000);
        timeout.unref();
        worker.on('message', m => {
            if (m.kind === 'files') {
                finished = true;
                clearTimeout(timeout);
                resolve(m.kept);
            }
            else if (m.kind === 'error') {
                clearTimeout(timeout);
                reject(new RemovalError(m.error, m.status));
            }
        });
        worker.on('error', () => { clearTimeout(timeout); reject(new RemovalError('File verification paused. Resume the saved removal.')); });
        worker.on('exit', code => {
            clearTimeout(timeout);
            if (!finished)
                reject(new RemovalError('File verification paused. Resume the saved removal.'));
        });
    });
}
export function readAndRemoveHubFiles(db: DB, files: FileItem[]): RemovalPlace[] {
    const referenced = new Set<string>();
    for (const meta of schema(db))
        for (const col of meta.cols.filter(c => c === 'path' || c.endsWith('_path')))
            for (const ref of db.prepare(`SELECT ${quote(col)} file FROM ${quote(meta.name)} WHERE ${quote(col)} IS NOT NULL`).iterate() as Iterable<Row>) {
                if (typeof ref.file !== 'string' || !path.isAbsolute(ref.file))
                    continue;
                try {
                    referenced.add(fs.realpathSync(ref.file));
                }
                catch { }
            }
    const kept: RemovalPlace[] = [];
    for (const file of files) {
        if (file.shared)
            continue;
        let reason: string | undefined;
        try {
            const stat = fs.lstatSync(file.path, { throwIfNoEntry: false });
            if (!stat)
                continue;
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== file.dev || stat.ino !== file.ino || stat.size !== file.size || stat.mtimeMs !== file.mtime || fs.realpathSync(file.path) !== file.path)
                reason = 'The file changed or acquired an unsafe filesystem link after confirmation.';
            else if (referenced.has(file.path))
                reason = 'Another saved record now uses the file.';
            else
                fs.unlinkSync(file.path);
        }
        catch {
            reason = 'The device could not safely remove the file.';
        }
        if (reason)
            kept.push({ name: 'Hub file kept for safety', count: 1, action: 'keep', reason });
    }
    return kept;
}
