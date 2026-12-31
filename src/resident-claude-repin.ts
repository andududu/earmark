import type { DB } from "./db.js";
import type { ResidentProfile } from "./resident-store.js";
import { acceptanceSubjectKey, lookupNativeAcceptance, type NativeAcceptanceSubject, type NativeExecutable } from "./native-runtime-acceptance.js";
import { CLAUDE_WAKE_KEY, readResidentClaudeWake } from "./resident-claude-wake.js";
import { CLAUDE_STEER_KEY, readResidentClaudeSteer } from "./resident-claude-steer.js";
import { CLAUDE_HOOK_KEY, readResidentClaudeHook } from "./resident-claude-hook.js";
import { randomUUID } from "node:crypto";
import { alertOwner } from "./resident-recovery.js";
export function allSwitchesCurrent(db: DB, p: ResidentProfile, running: NativeExecutable): boolean {
    for (const read of [readResidentClaudeWake, readResidentClaudeSteer, readResidentClaudeHook] as ((db: DB) => any)[]) {
        let c;
        try {
            c = read(db);
        }
        catch {
            return false;
        }
        if (!c?.enabled || c.machine !== p.machine)
            continue;
        const pinned: NativeExecutable | undefined = c.subject?.owner?.executable;
        try {
            if (c.sessionUuid !== p.session_uuid || !pinned || !same(pinned, running) || lookupNativeAcceptance(db, c.subject).outcome !== "passed")
                return false;
        }
        catch {
            return false;
        }
    }
    return true;
}
export function retireVersionAlerts(db: DB, now: number): number {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='for_you_updates'").get())
        return 0;
    const n = db.prepare(`UPDATE for_you_updates SET state='archived',archived_at=? WHERE sender='earmark' AND category='assistant-health'
    AND state='unseen' AND (body LIKE '⚠️ Resident''s new session runs Claude Code %' OR body LIKE '⚠️ Resident is now running Claude Code %')`).run(now).changes;
    if (n)
        console.error(`earmark resident-move: switch carry: retired ${n} unseen version alert(s): every switch now runs on a passed record`);
    return n;
}
export const REPIN_LOG_KEY = "resident_claude_repin:v1";
export type CarryOutcome = "carried" | "carry_no_record" | "carry_disabled" | "carry_other_machine" | "carry_unlinked";
export interface RepinEntry {
    at: number;
    switch: "wake" | "steer" | "hook";
    from: string;
    to: string;
    outcome: "repinned" | "no_record" | CarryOutcome;
    message_id?: number | null;
    from_session?: string;
    to_session?: string;
}
export function readRepinLog(db: DB): RepinEntry[] {
    try {
        return JSON.parse((db.prepare("SELECT v FROM meta WHERE k=?").get(REPIN_LOG_KEY) as {
            v: string;
        } | undefined)?.v ?? "[]");
    }
    catch {
        return [];
    }
}
function log(db: DB, entry: RepinEntry): void {
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(REPIN_LOG_KEY, JSON.stringify([entry, ...readRepinLog(db)].slice(0, 20)));
}
const same = (a: NativeExecutable, b: NativeExecutable) => a.realpath === b.realpath && a.sha256 === b.sha256 && a.size === b.size;
export function repinSubject(db: DB, pinned: NativeAcceptanceSubject, running: NativeExecutable): NativeAcceptanceSubject | null {
    const candidate: NativeAcceptanceSubject = { ...pinned, owner: { ...pinned.owner, executable: { realpath: running.realpath, sha256: running.sha256, size: running.size } } };
    return lookupNativeAcceptance(db, candidate).outcome === "passed" ? candidate : null;
}
export function repinClaudeSwitches(db: DB, p: ResidentProfile, observe: () => NativeExecutable | null, now = Date.now()): ("wake" | "steer")[] {
    if (p.harness !== "claude-code" || !p.session_uuid)
        return [];
    const on = [readResidentClaudeWake, readResidentClaudeSteer].some(read => { try {
        const c = read(db);
        return !!c?.enabled && c.machine === p.machine && c.sessionUuid === p.session_uuid;
    }
    catch {
        return false;
    } });
    const running = on ? observe() : null;
    if (!running)
        return [];
    const moved: ("wake" | "steer")[] = [];
    const switches = [
        { name: "wake" as const, key: CLAUDE_WAKE_KEY, read: readResidentClaudeWake },
        { name: "steer" as const, key: CLAUDE_STEER_KEY, read: readResidentClaudeSteer },
    ];
    let missing = false;
    for (const sw of switches) {
        let c;
        try {
            c = sw.read(db);
        }
        catch {
            continue;
        }
        if (!c?.enabled || c.machine !== p.machine || c.sessionUuid !== p.session_uuid)
            continue;
        const pinned = c.subject.owner.executable;
        if (same(pinned, running))
            continue;
        const next = repinSubject(db, c.subject, running);
        if (!next) {
            if (!readRepinLog(db).some(e => e.switch === sw.name && e.to === running.sha256 && e.outcome === "no_record")) {
                log(db, { at: now, switch: sw.name, from: pinned.sha256, to: running.sha256, outcome: "no_record" });
                missing = true;
            }
            continue;
        }
        db.transaction(() => {
            const fresh = sw.read(db);
            if (!fresh || fresh.generation !== c.generation)
                return;
            const updated = { ...fresh, subject: next, subjectKey: acceptanceSubjectKey(next), generation: `${fresh.generation}:repin:${now}`, updatedAt: now };
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(updated), sw.key);
            log(db, { at: now, switch: sw.name, from: pinned.sha256, to: running.sha256, outcome: "repinned" });
            moved.push(sw.name);
        }).immediate();
    }
    if (missing) {
        const version = running.realpath.split("/").pop() ?? "a new version";
        let sent: {
            message_id: number | null;
        } = { message_id: null };
        try {
            sent = alertOwner(db, p, `⚠️ Resident is now running Claude Code ${version}, which hasn't passed Earmark's wake and follow-up checks, so Earmark can't type into its session. Your messages still reach its inbox. The checks need running for this version.`, now, "if_unseen");
        }
        catch { }
        const entries = readRepinLog(db);
        for (const e of entries)
            if (e.at === now && e.outcome === "no_record")
                e.message_id = sent.message_id;
        db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(entries), REPIN_LOG_KEY);
    }
    else if (moved.length && allSwitchesCurrent(db, p, running))
        retireVersionAlerts(db, now);
    return moved;
}
const unreadableSaid = new Set<string>();
export function earlierResidentBinding(db: DB, current: string, named: string): boolean {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_handovers'").get())
        return false;
    const source = db.prepare(`SELECT json_extract(source_json,'$.session_uuid') s FROM resident_handovers
    WHERE state='committed' AND json_extract(target_json,'$.session_uuid')=? ORDER BY created_at DESC LIMIT 1`);
    const seen = new Set<string>([current]);
    for (let at = current, i = 0; i < 50; i++) {
        const prev = (source.get(at) as {
            s: string | null;
        } | undefined)?.s;
        if (!prev || seen.has(prev))
            return false;
        if (prev === named)
            return true;
        seen.add(prev);
        at = prev;
    }
    return false;
}
export function carryClaudeSwitches(db: DB, p: ResidentProfile, observe: () => NativeExecutable | null, now = Date.now()): ("wake" | "steer" | "hook")[] {
    if (p.harness !== "claude-code" || !p.session_uuid || p.launch_id == null || p.launch_bind_nonce_hash)
        return [];
    const switches = [
        { name: "wake" as const, key: CLAUDE_WAKE_KEY, read: readResidentClaudeWake as (db: DB) => any, launch: true },
        { name: "steer" as const, key: CLAUDE_STEER_KEY, read: readResidentClaudeSteer as (db: DB) => any, launch: true },
        { name: "hook" as const, key: CLAUDE_HOOK_KEY, read: readResidentClaudeHook as (db: DB) => any, launch: false },
    ];
    const stale = switches.map(sw => { try {
        return { sw, c: sw.read(db) };
    }
    catch {
        return { sw, c: null };
    } })
        .filter(x => x.c && typeof x.c.sessionUuid === "string" && x.c.sessionUuid !== p.session_uuid);
    if (!stale.length)
        return [];
    const decided = (name: string, outcome: CarryOutcome, to: string) => readRepinLog(db).some(e => e.switch === name && e.outcome === outcome && e.to_session === p.session_uuid && e.to === to);
    const say = (name: string, c: any, outcome: CarryOutcome, to: string, detail: string): boolean => {
        if (decided(name, outcome, to))
            return false;
        log(db, { at: now, switch: name as RepinEntry["switch"], from: c.subject?.owner?.executable?.sha256 ?? "", to, outcome,
            from_session: c.sessionUuid, to_session: p.session_uuid! });
        console.error(`earmark resident-move: switch carry: ${name} ${c.sessionUuid.slice(0, 8)} -> ${p.session_uuid!.slice(0, 8)}: ${detail}`);
        return true;
    };
    const build = (e: NativeExecutable | undefined) => e ? `${e.realpath.split("/").pop()} (${e.sha256.slice(0, 12)})` : "unknown";
    const live = stale.filter(({ sw, c }) => {
        if (!earlierResidentBinding(db, p.session_uuid!, c.sessionUuid)) {
            say(sw.name, c, "carry_unlinked", "", "not carried: the session it names is not an earlier binding of Resident's (no committed handover chain to this one)");
            return false;
        }
        if (!c.enabled) {
            say(sw.name, c, "carry_disabled", "", "not carried: it was off, and only Owner or an operator turns it on");
            return false;
        }
        if (c.machine !== p.machine) {
            say(sw.name, c, "carry_other_machine", "", `not carried: it is for ${c.machine}, Resident runs on ${p.machine}`);
            return false;
        }
        return true;
    });
    if (!live.length)
        return [];
    const running = observe();
    if (!running) {
        if (!unreadableSaid.has(p.session_uuid)) {
            unreadableSaid.add(p.session_uuid);
            console.error(`earmark resident-move: switch carry: ${live.map(x => x.sw.name).join(",")} waiting: the running image of ${p.session_uuid.slice(0, 8)} is unreadable`);
        }
        return [];
    }
    const carried: ("wake" | "steer" | "hook")[] = [];
    const missing: string[] = [];
    for (const { sw, c } of live) {
        const pinned: NativeExecutable | undefined = c.subject?.owner?.executable;
        let next: NativeAcceptanceSubject | null = null;
        try {
            next = repinSubject(db, c.subject, running);
        }
        catch {
            next = null;
        }
        if (!next) {
            const why = pinned && same(pinned, running) ? "its own record no longer passes"
                : `the new session runs ${build(running)}, the switch was accepted on ${build(pinned)}, and no passed record exists for ${build(running)}`;
            if (say(sw.name, c, "carry_no_record", running.sha256, `not carried: ${why}; it stays as it was`))
                missing.push(sw.name);
            continue;
        }
        const done = db.transaction(() => {
            const fresh = sw.read(db);
            if (!fresh || fresh.generation !== c.generation || !fresh.enabled || fresh.sessionUuid !== c.sessionUuid)
                return false;
            const updated = { ...fresh, sessionUuid: p.session_uuid!, ...(sw.launch ? { launchId: p.launch_id! } : {}),
                subject: next, subjectKey: acceptanceSubjectKey(next!), generation: randomUUID(), updatedAt: now };
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(updated), sw.key);
            return true;
        }).immediate();
        if (!done) {
            console.error(`earmark resident-move: switch carry: ${sw.name} skipped: it changed while being carried`);
            continue;
        }
        say(sw.name, c, "carried", running.sha256, pinned && same(pinned, running)
            ? `carried on the same build ${build(running)}` : `carried and re-pinned from ${build(pinned)} to the passed record for ${build(running)}`);
        carried.push(sw.name);
    }
    if (missing.length) {
        const version = running.realpath.split("/").pop() ?? "a new version";
        const names: Record<string, string> = { wake: "wake", steer: "follow-up", hook: "delivery-hook" };
        const checks = missing.map(n => names[n]), list = checks.length > 1 ? `${checks.slice(0, -1).join(", ")} and ${checks.at(-1)}` : checks[0];
        try {
            const sent = alertOwner(db, p, `⚠️ Resident's new session runs Claude Code ${version}, which hasn't passed Earmark's ${list} ${checks.length > 1 ? "checks" : "check"}, so Earmark can't reach it that way. Your messages still reach its inbox. The ${checks.length > 1 ? "checks need" : "check needs"} running for this version.`, now, "if_unseen");
            const entries = readRepinLog(db);
            for (const e of entries)
                if (e.at === now && e.outcome === "carry_no_record")
                    e.message_id = sent.message_id;
            db.prepare("UPDATE meta SET v=? WHERE k=?").run(JSON.stringify(entries), REPIN_LOG_KEY);
        }
        catch (e) {
            console.error(`earmark resident-move: switch carry: alert failed: ${(e as Error).message}`);
        }
    }
    else if (carried.length && allSwitchesCurrent(db, p, running))
        retireVersionAlerts(db, now);
    return carried;
}
