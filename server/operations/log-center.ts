import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { storagePaths } from "../storage-paths.js"
import { assistantTraceSchema, traceSummarySchema, type AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import type { AgentLogCursor, AgentLogDetail, AgentLogEntry, AgentLogFilter, AgentLogPage } from "../../shared/schemas/agent-log.js"
import { logEventSchema, type LogEvent, type LogFilter, type LogPage, type RuntimeCode } from "../../shared/schemas/log-center.js"
import { appendEntry, createExecutionIndex, executionDetail, executionPage, finalizedTrace, type ExecutionCodec } from "./agent-log.js"
import { claimDraft, createDraftIndex, expireDraftIndex, trackDraft } from "./log-drafts.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { componentLabels, componentRef } from "./log-component.js"
import { readLogPage } from "./log-page.js"
import { readStoredTrace } from "./schemas/agent-log.js"
import { ServiceError } from "../errors.js"

const days = 14
const unavailable = () => new ServiceError("unavailable", "无法读取运行日志，请检查实例目录和磁盘空间。")

type ActiveTrace = { identity: string; workspace: string | null; started: number; seq: number; failed: boolean }
function identityOf(t: AssistantTrace) {
    return JSON.stringify([t.requestId, t.conversationId, t.startedAt, t.surface, t.workspaceId, t.provider, t.model, t.instance])
}

// Community has one administrator. This instance history is separate from per-session, live diagnostics.
export class LogCenter {
    private db?: Database.Database
    private cleanup?: NodeJS.Timeout
    private readonly failedTraces = new Set<string | null>()
    private readonly active = new Map<string, ActiveTrace>()
    private readonly missedStarts = new Map<string, number>()
    private readonly failedEvents = new Set<string | null>()
    private maintenanceFailed = false
    private closed = false

    constructor(private readonly dataDir: string, private readonly now = Date.now, private readonly codec?: ExecutionCodec) {}

    // Constructing a service graph for a standalone operation must not acquire a database or timer.
    start() {
        if (this.closed || this.cleanup) return
        this.maintain()
        this.cleanup = setInterval(() => this.maintain(), 60 * 60 * 1000).unref()
    }

    private cutoff() { return this.now() - days * 86_400_000 }

    private open() {
        if (this.closed) throw unavailable()
        if (this.db) return this.db
        const db = new Database(storagePaths(this.dataDir).tracePath, { timeout: 50 })
        try {
            // Each successful append is durable even if the final report never arrives.
            db.pragma("journal_mode = WAL")
            db.pragma("synchronous = FULL")
            db.pragma("foreign_keys = ON")
            db.exec(`
                CREATE TABLE IF NOT EXISTS traces (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, trace TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
                    conversation TEXT NOT NULL, started INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
                    outcome TEXT NOT NULL, summary TEXT NOT NULL, report TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS trace_time ON traces(started);
                CREATE INDEX IF NOT EXISTS trace_thread ON traces(conversation);
                CREATE INDEX IF NOT EXISTS trace_request ON traces(request);
                CREATE INDEX IF NOT EXISTS trace_scope ON traces(json_extract(summary, '$.workspaceId'), seq);
                CREATE TABLE IF NOT EXISTS log_events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, workspace TEXT,
                    started INTEGER NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL, report TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS log_time ON log_events(started);
                CREATE INDEX IF NOT EXISTS log_workspace ON log_events(workspace, started);
                CREATE INDEX IF NOT EXISTS log_scope ON log_events(workspace, seq);
                CREATE INDEX IF NOT EXISTS log_parent ON log_events(workspace, json_extract(report, '$.parentRequestId'))
                    WHERE kind = 'runtime';
            `)
            createDraftIndex(db)
            createExecutionIndex(db)
            this.db = db
            return db
        } catch (error) {
            db.close()
            throw error
        }
    }

    private maintain() {
        try {
            const db = this.open()
            const cutoff = this.cutoff()
            db.prepare("DELETE FROM traces WHERE started <= ?").run(cutoff)
            db.prepare("DELETE FROM log_events WHERE started <= ?").run(cutoff)
            expireDraftIndex(db, cutoff)
            for (const [id, trace] of this.active) if (trace.started <= cutoff) this.active.delete(id)
            for (const [id, started] of this.missedStarts) if (started <= cutoff) this.missedStarts.delete(id)
            this.maintenanceFailed = false
        } catch { this.maintenanceFailed = true }
    }

    runtime(workspaceId: string, code: RuntimeCode, componentId?: string, parentRequestId?: string) {
        this.record({ kind: "runtime", code, workspaceId, componentRef: componentId && componentRef(componentId), parentRequestId, requestId: randomUUID(), startedAt: this.now(),
            elapsedMs: 0, outcome: "failed" })
    }

    readonly record = (value: LogEvent, draft?: string) => {
        let owner = value.workspaceId ?? null
        try {
            if (this.closed) return
            const event = logEventSchema.parse(value)
            const db = this.open()
            db.transaction(() => {
                if (event.kind === "runtime" && event.parentRequestId) {
                    const parent = db.prepare(`SELECT 1 FROM log_events WHERE id = ? AND workspace = ? AND kind = 'query'
                        AND outcome = 'failed' AND started > ? AND json_extract(report, '$.componentRef') = ?`)
                        .get(event.parentRequestId, event.workspaceId, this.cutoff(), event.componentRef ?? null)
                    if (!parent || event.code !== "auto_refresh_failure") delete event.parentRequestId
                    // Multiple observers can report the same failed refresh. Never merge separate query attempts.
                    else if (db.prepare(`SELECT 1 FROM log_events WHERE workspace = ? AND kind = 'runtime'
                        AND json_extract(report, '$.parentRequestId') = ? LIMIT 1`).get(event.workspaceId, event.parentRequestId)) return
                }
                if (draft && !event.workspaceId) event.workspaceId = trackDraft(db, draft, event.requestId, event.startedAt)
                owner = event.workspaceId ?? null
                if (draft && event.code === "create" && event.workspaceId && event.outcome === "succeeded") {
                    claimDraft(db, draft, event.workspaceId, this.now())
                }
                db.prepare("INSERT INTO log_events (id, workspace, started, kind, outcome, report) VALUES (?, ?, ?, ?, ?, ?)")
                    .run(event.requestId, event.workspaceId ?? null, event.startedAt, event.kind, event.outcome, JSON.stringify(event))
                db.prepare("DELETE FROM log_events WHERE started <= ?").run(this.cutoff())
            })()
            this.failedEvents.delete(owner)
        } catch {
            this.failedEvents.add(owner)
        }
    }

    readonly beginTrace = (initial: AssistantTrace, draft?: string) => {
        const current = this.active.get(initial.traceId)
        if (current) {
            // Appends carry only the trace ID. Stop accepting both streams if
            // their owners can no longer be distinguished.
            this.active.delete(initial.traceId)
            this.failedTraces.add(current.workspace)
            return
        }
        this.writeTrace(initial, draft, true)
    }
    readonly save = (value: AssistantTrace, draft?: string) => this.writeTrace(value, draft, false)

    readonly appendTrace = (traceId: string, entry: AgentLogEntry) => {
        const current = this.active.get(traceId)
        if (!current || this.closed) return
        try {
            if (!this.codec || entry.seq <= current.seq) throw unavailable()
            appendEntry(this.open(), this.codec, traceId, entry)
            if (entry.seq !== current.seq + 1) {
                current.failed = true
                this.failedTraces.add(current.workspace)
            }
            current.seq = entry.seq
        } catch {
            current.failed = true
            this.failedTraces.add(current.workspace)
        }
    }

    private writeTrace(value: AssistantTrace, draft: string | undefined, begin: boolean) {
        let owner = value.workspaceId ?? null
        const current = !begin && this.active.get(value.traceId)
        const missed = !begin && this.missedStarts.delete(value.traceId)
        let finishing = false
        try {
            if (this.closed) return
            const identity = identityOf(value)
            if (current && current.identity !== identity) throw unavailable()
            finishing = !!current
            const report = assistantTraceSchema.parse(value)
            if (begin && (report.outcome !== "partial" || !report.incomplete || report.events.length)) throw unavailable()
            // A transient failure to open the journal can recover by finish.
            // Keep the public report in that case without claiming a full run.
            if (missed || current && current.failed) report.incomplete = true
            const db = this.open()
            db.transaction(() => {
                if (current) {
                    // The first workspace save can claim an in-flight preview.
                    // The original index, not the closing caller, owns this association.
                    const row = db.prepare<[string], { workspace: string | null; entries: number }>(`
                        SELECT json_extract(t.summary, '$.workspaceId') AS workspace,
                            (SELECT count(*) FROM agent_entries WHERE trace = t.trace) AS entries
                        FROM traces t JOIN agent_runs r ON r.trace = t.trace WHERE t.trace = ? AND r.finished = 0`).get(report.traceId)
                    if (!row) throw unavailable()
                    report.workspaceId = row.workspace ?? undefined
                    if (row.entries !== current.seq) {
                        current.failed = true
                        report.incomplete = true
                    }
                } else if (draft && !report.workspaceId) {
                    report.workspaceId = trackDraft(db, draft, report.traceId, report.startedAt)
                }
                owner = report.workspaceId ?? null
                const body = JSON.stringify(report)
                const summary = JSON.stringify(traceSummarySchema.strip().parse(report))
                if (current) {
                    db.prepare("UPDATE traces SET outcome = ?, summary = ?, report = ? WHERE trace = ?")
                        .run(report.outcome, summary, body, report.traceId)
                    db.prepare("UPDATE agent_runs SET finished = 1, incomplete = ? WHERE trace = ?")
                        .run(Number(report.incomplete), report.traceId)
                } else {
                    db.prepare(`INSERT INTO traces (trace, request, conversation, started, provider, model, outcome, summary, report)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(report.traceId, report.requestId, report.conversationId,
                        report.startedAt, report.provider, report.model, report.outcome, summary, body)
                    if (begin) db.prepare("INSERT INTO agent_runs(trace) VALUES (?)").run(report.traceId)
                }
                db.prepare("DELETE FROM traces WHERE started <= ?").run(this.cutoff())
            })()
            if (begin) this.active.set(report.traceId, { identity, workspace: owner, started: report.startedAt, seq: 0, failed: false })
            if (missed || current && current.failed) this.failedTraces.add(owner)
            else this.failedTraces.delete(owner)
        } catch {
            if (begin) this.missedStarts.set(value.traceId, value.startedAt)
            this.failedTraces.add(owner)
        } finally {
            if (finishing) this.active.delete(value.traceId)
        }
    }

    executions(filter: AgentLogFilter): AgentLogPage {
        try {
            const page = executionPage(this.open(), this.active, filter, this.cutoff())
            const failures = this.failedTraces
            const scope = filter.scope === "unassigned" ? null : filter.workspaceId
            return { ...page, days, writeFailed: this.maintenanceFailed || (scope === undefined ? failures.size > 0 : failures.has(scope)) }
        } catch {
            throw unavailable()
        }
    }

    execution(id: string, cursor: AgentLogCursor = {}): AgentLogDetail {
        try {
            const db = this.open()
            const detail = db.transaction(() => executionDetail(db, this.active, this.codec, id, this.cutoff(), cursor.after))()
            if (detail) return detail
        } catch {
            throw unavailable()
        }
        throw new ServiceError("not_found", "执行记录不存在或已过期。")
    }

    list(workspaceId: string | null, filter: LogFilter, document?: () => WorkspaceDocument): LogPage {
        try {
            const db = this.open()
            const page = db.transaction(() => readLogPage(db, workspaceId, filter, this.cutoff()))()
            const writeFailed = this.maintenanceFailed || this.failedTraces.has(workspaceId) || this.failedEvents.has(workspaceId)
            const components = document ? componentLabels(page.items, document) : {}
            return { ...page, components, days, writeFailed }
        } catch {
            throw unavailable()
        }
    }

    read(id: string, workspaceId: string | null) {
        try {
            const row = this.open().prepare<[string, number, string | null], { report: string }>(
                `SELECT report FROM traces t WHERE trace = ? AND started > ? AND json_extract(summary, '$.workspaceId') IS ?
                    AND ${finalizedTrace}`,
            ).get(id, this.cutoff(), workspaceId)
            if (row) {
                const trace = readStoredTrace(JSON.parse(row.report))
                if (trace.traceId === id && (trace.workspaceId ?? null) === workspaceId) return trace
            }
        } catch {
            throw unavailable()
        }
        throw new ServiceError("not_found", "运行日志不存在或已过期。")
    }

    close() {
        this.closed = true
        this.active.clear()
        this.missedStarts.clear()
        clearInterval(this.cleanup)
        this.db?.close()
    }
}
