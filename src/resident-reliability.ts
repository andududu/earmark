import fs from "node:fs";
import { resultAddressSql, resultAddressParams } from "./result-address.js";
import { nativeEligibility, responseDeliveryEvidence } from "./resident-delivery-evidence.js";
import { createHash } from "node:crypto";
import type { DB } from "./db.js";
import type { PendingWake } from "./resident-wake.js";
import { ResidentStore, type ResidentProfile } from "./resident-store.js";
import { residentRequestRevision } from "./resident-replies.js";
import { isResidentOwnerRequest } from "./resident-wake-work.js";
import { guardDeliveryStatus } from "./resident-guard-sentinel.js";
import { freshWorkerResult } from "./resident-worker-result.js";
import { readResidentDispatch } from "./resident-dispatch.js";
export const RECEIPT_TARGET_MS = 30000, FAILURE_TARGET_MS = 60000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type Dispatch = {
    id: string;
    session_uuid: string;
    launch_id: number;
    machine: string;
    created_at: number;
    binding_sha256: string;
    prompt_sha256: string;
    checkpoint_json: string;
    native_at: number | null;
    read_at: number | null;
    handled_at: number | null;
    handling_kind: string | null;
    native_state: string;
    fault: string | null;
};
export function ensureReliabilitySchema(db: DB, now = Date.now()): void {
    db.exec(`CREATE TABLE IF NOT EXISTS resident_dispatch_receipts(
    id TEXT PRIMARY KEY,session_uuid TEXT NOT NULL,launch_id INTEGER NOT NULL,machine TEXT NOT NULL,
    created_at INTEGER NOT NULL,prompt_sha256 TEXT NOT NULL,checkpoint_json TEXT NOT NULL,
    binding_sha256 TEXT,native_pid INTEGER,pane_id TEXT,pane_pid INTEGER,target TEXT,
    native_at INTEGER,read_at INTEGER,handled_at INTEGER,handling_kind TEXT,native_state TEXT NOT NULL,fault TEXT,scan_order INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS resident_dispatch_work(
      dispatch_id TEXT NOT NULL REFERENCES resident_dispatch_receipts(id),kind TEXT NOT NULL,
      ref_id INTEGER NOT NULL,revision TEXT NOT NULL,saved_at INTEGER NOT NULL,
      PRIMARY KEY(dispatch_id,kind,ref_id));`);
    db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES('resident_reliability_since',?)").run(String(now));
    const columns = (db.prepare("PRAGMA table_info(resident_dispatch_receipts)").all() as {
        name: string;
    }[]).map(r => r.name);
    for (const [name, type] of [["handled_at", "INTEGER"], ["handling_kind", "TEXT"], ["binding_sha256", "TEXT"], ["native_pid", "INTEGER"], ["pane_id", "TEXT"], ["pane_pid", "INTEGER"], ["target", "TEXT"], ["scan_order", "INTEGER NOT NULL DEFAULT 0"]])
        if (!columns.includes(name))
            db.exec(`ALTER TABLE resident_dispatch_receipts ADD COLUMN ${name} ${type}`);
    db.exec("CREATE INDEX IF NOT EXISTS resident_receipt_observer ON resident_dispatch_receipts(session_uuid,launch_id,native_at,scan_order,created_at,id)");
}
export function recordNativeDispatch(db: DB, v: PendingWake): void {
    ensureReliabilitySchema(db, v.createdAt);
    db.prepare(`INSERT OR IGNORE INTO resident_dispatch_receipts
    (id,session_uuid,launch_id,machine,created_at,prompt_sha256,checkpoint_json,native_state,binding_sha256,native_pid,pane_id,pane_pid,target)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.id, v.sessionUuid, v.launchId, v.queue!.machine, v.createdAt, v.queue!.promptSha256, JSON.stringify(v.checkpoint), v.queue!.state, v.queue!.bindingSha256, v.nativePid, v.paneId, v.panePid, v.target);
    const p = new ResidentStore(db).getProfile();
    for (const r of new ResidentStore(db).pendingRequests(1000)) {
        const at = Date.parse(r.created_at);
        if (r.id > v.newestRequestId || !Number.isFinite(at))
            continue;
        db.prepare("INSERT OR IGNORE INTO resident_dispatch_work VALUES(?,?,?,?,?)")
            .run(v.id, isResidentOwnerRequest(r, p) ? "owner" : "request", r.id, residentRequestRevision(r), at);
    }
}
export function recordDispatchWorker(db: DB, v: PendingWake, worker: number): void {
    if (!worker)
        return;
    const r = db.prepare(`SELECT m.body,m.ts,m.from_handle,m.to_addr,m.kind,m.reply_to FROM ledger_messages m WHERE m.id=? AND ${resultAddressSql(db)}`).get(worker, ...resultAddressParams(new ResidentStore(db).getProfile().handle)) as {
        body: string;
        ts: string;
    } | undefined;
    if (r)
        db.prepare("INSERT OR IGNORE INTO resident_dispatch_work VALUES(?,'worker',?,?,?)")
            .run(v.id, worker, sha(JSON.stringify(r)), Date.parse(r.ts));
}
export function recordNativeState(db: DB, v: PendingWake): void {
    ensureReliabilitySchema(db);
    db.prepare("UPDATE resident_dispatch_receipts SET native_state=?,fault=? WHERE id=?")
        .run(v.queue!.state, v.queue!.heldReason ?? null, v.id);
}
export function cancelDispatchBeforeWrite(db: DB, id: string): void {
    ensureReliabilitySchema(db);
    db.prepare("UPDATE resident_dispatch_receipts SET native_state='cancelled',fault='proven_not_written' WHERE id=? AND native_at IS NULL").run(id);
}
export function workAlreadyDispatched(db: DB, p: ResidentProfile, kind: "owner" | "worker" | "request", id: number, revision?: string, except?: string): boolean {
    if (p.harness !== "codex")
        return false;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_dispatch_receipts'").get())
        return false;
    if (kind === "worker") {
        const r = db.prepare(`SELECT m.body,m.ts,m.from_handle,m.to_addr,m.kind,m.reply_to FROM ledger_messages m WHERE m.id=? AND ${resultAddressSql(db)}`).get(id, ...resultAddressParams(p.handle));
        if (!r)
            return false;
        revision = sha(JSON.stringify(r));
    }
    return Boolean(db.prepare(`SELECT 1 FROM resident_dispatch_work w JOIN resident_dispatch_receipts d ON d.id=w.dispatch_id
    WHERE w.kind=? AND w.ref_id=? AND w.revision=?
      AND d.id!=?
      AND (d.native_at IS NOT NULL OR d.native_state IN ('submitting','accepted','held','consumed')) LIMIT 1`)
        .get(kind, id, revision, except ?? ""));
}
export function transportFailureDetail(db: DB, now = Date.now()): string {
    const p = db.prepare("SELECT enabled,session_uuid,launch_id FROM resident_profile WHERE id='resident'").get() as {
        enabled: number;
        session_uuid: string | null;
        launch_id: number | null;
    } | undefined;
    if (!p)
        return "";
    const eligibility = nativeEligibility(readResidentDispatch(db), { ...p, enabled: Boolean(p.enabled) }, now);
    if (eligibility.state !== "fault")
        return "";
    return eligibility.reason === "native_transport_unavailable"
        ? " Native queue delivery is unavailable or unqualified; no composer fallback was attempted."
        : " Resident's bound native owner is unavailable; no replacement session was started.";
}
export function scanCanonicalReceipt(v: {
    id: string;
    session_uuid: string;
    created_at: number;
    prompt_sha256: string;
    checkpoint_json: string;
}, now = Date.now(), budget = 4 * 1024 * 1024): {
    checkpoint: string;
    at: number | null;
    fault: string | null;
    bytes: number;
} {
    if (v.checkpoint_json.length > 16384)
        throw Error("receipt_descriptor_unavailable");
    const c = JSON.parse(v.checkpoint_json), next = { ...c };
    let fd: number | undefined, read = 0;
    try {
        if (![c.dev, c.ino, c.cursor, c.offset].every(n => Number.isSafeInteger(n) && n >= 0) || typeof c.file !== "string" ||
            !c.file.endsWith(v.session_uuid + ".jsonl") || !Number.isSafeInteger(budget) || budget < 1)
            throw Error();
        const meta = fs.lstatSync(c.file);
        if (!meta.isFile() || meta.isSymbolicLink() || meta.uid !== process.getuid?.())
            throw Error();
        fd = fs.openSync(c.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (stat.dev !== c.dev || stat.ino !== c.ino || stat.size < c.cursor)
            throw Error();
        for (let batch = 0; batch < 4 && next.cursor < stat.size && read < budget; batch++) {
            const bytes = Buffer.alloc(Math.min(1024 * 1024, stat.size - next.cursor, budget - read));
            const count = fs.readSync(fd, bytes, 0, bytes.length, next.cursor);
            if (count !== bytes.length)
                throw Error();
            read += count;
            let start = 0, end: number;
            while ((end = bytes.indexOf(10, start)) >= 0) {
                if (!next.skipping) {
                    let r: any;
                    try {
                        r = JSON.parse(bytes.subarray(start, end).toString("utf8"));
                    }
                    catch { }
                    const p = r?.payload, content = p?.content;
                    const text = r?.type === "event_msg" && p?.type === "user_message" ? p.message :
                        r?.type === "response_item" && p?.type === "message" && p?.role === "user" && Array.isArray(content) &&
                            content.length === 1 && content[0]?.type === "input_text" ? content[0].text : null;
                    const at = typeof r?.timestamp === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(r.timestamp) ? Date.parse(r.timestamp) : NaN;
                    if (typeof text === "string" && Number.isFinite(at) && at >= v.created_at && at <= now + 5000 &&
                        text.endsWith(`[earmark-native-queue:${v.id}]`) && sha(text) === v.prompt_sha256)
                        return { checkpoint: JSON.stringify(next), at, fault: null, bytes: read };
                }
                next.skipping = false;
                start = end + 1;
            }
            if (start)
                next.cursor += start;
            else if (bytes.length === 1024 * 1024) {
                next.cursor += bytes.length;
                next.skipping = true;
            }
            else
                break;
        }
        return { checkpoint: JSON.stringify(next), at: null, fault: null, bytes: read };
    }
    catch {
        return { checkpoint: v.checkpoint_json, at: null, fault: "native_receipt_unavailable", bytes: read };
    }
    finally {
        if (fd !== undefined)
            fs.closeSync(fd);
    }
}
export function observeNativeReceipts(db: DB, now = Date.now(), id?: string): void {
    const p = new ResidentStore(db).getProfile();
    const order = (db.prepare("SELECT COALESCE(MAX(scan_order),0)+1 n FROM resident_dispatch_receipts").get() as {
        n: number;
    }).n;
    if (!Number.isSafeInteger(order))
        return;
    let budget = 4 * 1024 * 1024;
    for (const row of db.prepare(`SELECT * FROM resident_dispatch_receipts WHERE session_uuid=? AND launch_id=? AND native_at IS NULL ${id ? "AND id=?" : ""} ORDER BY scan_order,created_at,id LIMIT 50`)
        .all(p.session_uuid, p.launch_id, ...(id ? [id] : [])) as Dispatch[]) {
        if (budget <= 0)
            break;
        try {
            const r = scanCanonicalReceipt(row, now, budget);
            budget -= r.bytes;
            db.prepare("UPDATE resident_dispatch_receipts SET checkpoint_json=?,native_at=COALESCE(native_at,?),fault=COALESCE(?,fault),scan_order=? WHERE id=? AND checkpoint_json=?")
                .run(r.checkpoint, r.at, r.fault, order, row.id, row.checkpoint_json);
        }
        catch {
            db.prepare("UPDATE resident_dispatch_receipts SET scan_order=?,fault='receipt_state_unavailable' WHERE id=?").run(order, row.id);
        }
    }
}
export function explicitDispatchRead(db: DB, p: ResidentProfile, id: string, binding: string, now = Date.now()): boolean {
    if (p.harness !== "codex")
        return false;
    observeNativeReceipts(db, now, id);
    return db.transaction(() => {
        const current = new ResidentStore(db).getProfile();
        if (current.harness !== p.harness || current.machine !== p.machine || current.session_uuid !== p.session_uuid || current.launch_id !== p.launch_id)
            return false;
        for (const w of db.prepare("SELECT * FROM resident_dispatch_work WHERE dispatch_id=?").all(id) as {
            kind: string;
            ref_id: number;
            revision: string;
        }[]) {
            if (w.kind === "owner" || w.kind === "request") {
                const r = new ResidentStore(db).request(w.ref_id);
                if (!r || r.status === "cancelled" || (w.kind === "owner" && !isResidentOwnerRequest(r, current)) || residentRequestRevision(r) !== w.revision)
                    return false;
            }
            else {
                const r = db.prepare(`SELECT m.body,m.ts,m.from_handle,m.to_addr,m.kind,m.reply_to FROM ledger_messages m
          JOIN ledger_agents a ON a.handle=m.from_handle AND a.external=0 WHERE m.id=? AND ${resultAddressSql(db)}`).get(w.ref_id, ...resultAddressParams(p.handle));
                if (!r || sha(JSON.stringify(r)) !== w.revision)
                    return false;
            }
        }
        return db.prepare(`UPDATE resident_dispatch_receipts SET read_at=COALESCE(read_at,?)
    WHERE id=? AND binding_sha256=? AND machine=? AND session_uuid=? AND launch_id=? AND native_at IS NOT NULL`)
            .run(now, id, binding, p.machine, p.session_uuid, p.launch_id).changes === 1;
    }).immediate();
}
export function genuineHandling(db: DB, p: ResidentProfile, requestId: number, revision: string, kind: "progress" | "final", now = Date.now()): void {
    if (p.harness !== "codex")
        return;
    const r = new ResidentStore(db).request(requestId);
    if (!r || !isResidentOwnerRequest(r, p) || residentRequestRevision(r) !== revision)
        return;
    observeNativeReceipts(db, now);
    db.prepare(`UPDATE resident_dispatch_receipts SET handled_at=COALESCE(handled_at,?),handling_kind=COALESCE(handling_kind,?)
    WHERE machine=? AND session_uuid=? AND launch_id=? AND native_at IS NOT NULL AND id IN
      (SELECT dispatch_id FROM resident_dispatch_work WHERE kind='owner' AND ref_id=? AND revision=?)`)
        .run(now, kind, p.machine, p.session_uuid, p.launch_id, requestId, revision);
}
export function loopHeartbeat(db: DB, name: string, phase: "start" | "finish" | "fail", now = Date.now()): void {
    db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(`resident_loop:${name}:${phase}`, String(now));
}
export function observedLoop(db: DB, name: string, work: () => Promise<unknown>, now = Date.now): () => void {
    let busy = false;
    const tick = () => {
        if (busy)
            return;
        busy = true;
        try {
            loopHeartbeat(db, name, "start", now());
        }
        catch { }
        void Promise.resolve().then(work).finally(() => { try {
            loopHeartbeat(db, name, "finish", now());
        }
        finally {
            busy = false;
        } })
            .catch(() => { });
    };
    Object.defineProperty(tick, "name", { value: `loop_${name.replace(/[^A-Za-z0-9_]/g, "_")}`.slice(0, 60) });
    return tick;
}
export function reliabilitySnapshot(db: DB, now = Date.now(), controllerDirectory?: string) {
    const p = new ResidentStore(db).getProfile();
    const rows = db.prepare(`SELECT id,created_at,native_at,read_at,handled_at,handling_kind,native_state,fault,prompt_sha256,checkpoint_json,binding_sha256,native_pid,pane_id,pane_pid,target
    FROM resident_dispatch_receipts WHERE machine=? AND session_uuid=? AND launch_id=? ORDER BY created_at DESC LIMIT 50`)
        .all(p.machine, p.session_uuid, p.launch_id) as (Dispatch & {
        checkpoint_json: string;
    })[];
    const loops = Object.fromEntries((db.prepare("SELECT k,v FROM meta WHERE k LIKE 'resident_loop:%'").all() as {
        k: string;
        v: string;
    }[])
        .map(r => [r.k.slice(14), Number(r.v)]));
    const hasResponses = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_response_supervision'").get());
    const since = Number((db.prepare("SELECT v FROM meta WHERE k='resident_reliability_since'").get() as {
        v: string;
    }).v);
    const undispatched: {
        kind: string;
        source: string;
        id: number;
        revision: string;
        saved_at: number;
        notice_id: number | null;
        notice_delivery_confirmed: boolean;
    }[] = new ResidentStore(db).pendingRequests(1000).flatMap(r => {
        const saved = Date.parse(r.created_at), revision = residentRequestRevision(r);
        if (!isResidentOwnerRequest(r, p) || !Number.isFinite(saved))
            return [];
        if (db.prepare(`SELECT 1 FROM resident_dispatch_work w JOIN resident_dispatch_receipts d ON d.id=w.dispatch_id
      WHERE w.kind='owner' AND w.ref_id=? AND w.revision=? AND d.session_uuid=? AND d.launch_id=? AND d.native_state!='cancelled' LIMIT 1`)
            .get(r.id, revision, p.session_uuid, p.launch_id))
            return [];
        const s = hasResponses ? db.prepare("SELECT last_notice_outbox_id FROM resident_response_supervision WHERE request_id=? AND revision=?").get(r.id, revision) as {
            last_notice_outbox_id: number | null;
        } | undefined : undefined;
        const notice = s?.last_notice_outbox_id ? db.prepare("SELECT status,remote_message_id FROM resident_outbox WHERE id=?").get(s.last_notice_outbox_id) as {
            status: string;
            remote_message_id: string | null;
        } | undefined : undefined;
        return [{ kind: "owner", source: r.source, id: r.id, revision, saved_at: Math.max(saved, since), notice_id: s?.last_notice_outbox_id ?? null,
                notice_delivery_confirmed: notice?.status === "sent" && /^[1-9]\d*$/.test(notice.remote_message_id ?? "") }];
    }).slice(0, 50);
    const worker = freshWorkerResult(db, p, now);
    if (worker && worker.oldestAt >= since && !db.prepare(`SELECT 1 FROM resident_dispatch_work w JOIN resident_dispatch_receipts d ON d.id=w.dispatch_id
    WHERE w.kind='worker' AND w.ref_id=? AND d.session_uuid=? AND d.launch_id=? AND d.native_state!='cancelled' LIMIT 1`)
        .get(worker.ref.id, p.session_uuid, p.launch_id))
        undispatched.push({ kind: "worker", source: "internal", id: worker.ref.id, revision: worker.ref.revision, saved_at: worker.oldestAt, notice_id: null, notice_delivery_confirmed: false });
    const owners = (id: string) => {
        const work = db.prepare(`SELECT w.ref_id,w.revision,w.saved_at,NOT EXISTS (
      SELECT 1 FROM resident_dispatch_work earlier JOIN resident_dispatch_receipts prior ON prior.id=earlier.dispatch_id
      JOIN resident_dispatch_receipts current ON current.id=w.dispatch_id
      WHERE earlier.kind='owner' AND earlier.ref_id=w.ref_id AND earlier.revision=w.revision
        AND prior.session_uuid=current.session_uuid AND prior.launch_id=current.launch_id
        AND prior.created_at<current.created_at AND prior.native_state!='cancelled'
    ) first_dispatch FROM resident_dispatch_work w WHERE w.dispatch_id=? AND w.kind='owner'`).all(id) as {
            ref_id: number;
            revision: string;
            saved_at: number;
            first_dispatch: number;
        }[];
        return work.filter(w => w.saved_at >= since || new ResidentStore(db).request(w.ref_id)?.status === "pending").map(w => {
            const r = new ResidentStore(db).request(w.ref_id);
            const s = hasResponses ? db.prepare("SELECT state,deadline_at,last_notice_outbox_id FROM resident_response_supervision WHERE request_id=? AND revision=?").get(w.ref_id, w.revision) as {
                state: string;
                deadline_at: number;
                last_notice_outbox_id: number | null;
            } | undefined : undefined;
            const notice = s?.last_notice_outbox_id ? db.prepare("SELECT status,remote_message_id FROM resident_outbox WHERE id=?").get(s.last_notice_outbox_id) as {
                status: string;
                remote_message_id: string | null;
            } | undefined : undefined;
            const delivery = r ? responseDeliveryEvidence(db, r, w.revision, now, since) : null;
            const batches = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_reply_batches'").get());
            const progress = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_progress'").get());
            const ledger = r?.source === "earmark" && r.status === "answered" ? db.prepare(`SELECT m.ts FROM ledger_messages m
        WHERE m.from_handle=? AND m.to_addr='human' AND (m.reply_to=? ${batches ? "OR m.id IN (SELECT ledger_message_id FROM resident_reply_batches b,json_each(CASE WHEN json_valid(b.request_ids_json) THEN b.request_ids_json ELSE '[]' END) ids WHERE ids.value=?)" : ""})
        ${progress ? "AND m.id NOT IN (SELECT ledger_message_id FROM resident_progress WHERE request_id=?)" : ""}
        ORDER BY m.id DESC LIMIT 1`).get(p.handle, r.ledger_message_id, ...(batches ? [r.id] : []), ...(progress ? [r.id] : [])) as {
                ts: string;
            } | undefined : undefined;
            return { id: w.ref_id, revision: w.revision, new_to_dispatch: Boolean(w.first_dispatch), delivery, work_stale: now >= (s?.deadline_at ?? Infinity), saved_at: Math.max(w.saved_at, since), current: Boolean(r && r.status !== "cancelled" && isResidentOwnerRequest(r, p) && residentRequestRevision(r) === w.revision),
                source: r?.source, state: s?.state ?? r?.status, deadline_at: Math.max(s?.deadline_at ?? w.saved_at + FAILURE_TARGET_MS, since + FAILURE_TARGET_MS),
                reply_delivery_confirmed: delivery?.final_delivery_confirmed ?? false,
                request_answered: r?.status === "answered", reply_saved: Boolean(ledger), reply_available_channel: ledger ? "earmark" : null, reply_available_at: ledger?.ts ?? null, reply_consumed_at: null,
                notice_id: s?.last_notice_outbox_id ?? null, notice_status: notice?.status ?? null,
                notice_delivery_confirmed: notice?.status === "sent" && /^[1-9]\d*$/.test(notice.remote_message_id ?? "") };
        });
    };
    const execution = readResidentDispatch(db);
    return { schema: 1, delivery_schema: 2, dispatch_eligibility: nativeEligibility(execution, p, now), observed_at: now, since, session_uuid: p.session_uuid, launch_id: p.launch_id, enabled: p.enabled, undispatched,
        observation: typeof execution?.evidence?.observer_phase === "string" ? Object.fromEntries(["phase", "file_bytes", "pending_bytes", "window_bytes", "cold_limit_bytes", "depth", "limit_depth"].map(k => [k, execution.evidence["observer_" + k] ?? null])) : undefined,
        native_turn: execution?.evidence?.turn === "active" ? "active" : execution?.evidence?.turn === "complete" ? "complete" : "unknown",
        controller: controllerDirectory ? guardDeliveryStatus(controllerDirectory, now) : null,
        telegram_enabled: p.telegram_enabled, loops, dispatches: rows.map(r => ({ id: r.id, created_at: r.created_at,
            native_at: r.native_at, read_at: r.read_at, handled_at: r.handled_at, handling_kind: r.handling_kind, native_state: r.native_state, fault: r.fault,
            binding_sha256: r.binding_sha256,
            prompt_sha256: r.prompt_sha256, checkpoint_json: r.checkpoint_json,
            owners: owners(r.id),
            worker_ids: (db.prepare("SELECT ref_id FROM resident_dispatch_work WHERE dispatch_id=? AND kind='worker'").all(r.id) as {
                ref_id: number;
            }[]).map(v => v.ref_id) })) };
}
export function guardReliabilityView(snapshot: ReturnType<typeof reliabilitySnapshot>) {
    const seen = new Set<string>();
    const fields = (value: any, keys: string[]) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k, value[k]]));
    return { ...snapshot, controller: undefined, dispatches: snapshot.dispatches.map(row => ({ ...row, owners: row.owners.map(owner => {
                const key = `${owner.id}:${owner.revision}`, value = fields(owner, ["id", "revision", "current", "source", "new_to_dispatch", "reply_delivery_confirmed", "reply_saved", "notice_delivery_confirmed"]);
                value.delivery_state = owner.delivery?.state ?? "unknown";
                if (!owner.delivery)
                    value.delivery = null;
                else if (owner.current && seen.has(key))
                    value.delivery_ref = key;
                if (owner.delivery && owner.current && !seen.has(key)) {
                    seen.add(key);
                    value.delivery = { failures: owner.delivery.failures.map(f => fields(f, ["key", "outbox_id", "kind", "fault", "notice_delivery_confirmed"])),
                        ...Object.fromEntries((["finals", "progress", "receipts"] as const).map(kind => [kind, owner.delivery![kind].map(p => fields(p, ["id", "status", "delivery_confirmed"]))])) };
                }
                return value;
            }) })) };
}
export const GUARD_VIEW_BYTE_LIMIT = 512 * 1024;
export function guardReliabilityResult(snapshot: ReturnType<typeof reliabilitySnapshot>) {
    const body = { ...guardReliabilityView(snapshot), headroom: { used_bytes: 0, limit_bytes: GUARD_VIEW_BYTE_LIMIT } };
    for (let i = 0; i < 4; i++) {
        const size = Buffer.byteLength(JSON.stringify(body), "utf8");
        if (size === body.headroom.used_bytes)
            break;
        body.headroom.used_bytes = size;
    }
    if (body.headroom.used_bytes > GUARD_VIEW_BYTE_LIMIT)
        return { status: 413 as const, body: { error: "guard_evidence_overflow", schema: 1, observed_at: snapshot.observed_at,
                limit_bytes: GUARD_VIEW_BYTE_LIMIT, used_bytes: body.headroom.used_bytes, truncated: false, recovery: "independent engineering inspection required" } };
    return { status: 200 as const, body };
}
