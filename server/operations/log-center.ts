import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { storagePaths } from "../storage-paths.js"
import { assistantTraceSchema, traceSummarySchema, type AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { logEventSchema, type LogEvent, type LogFilter, type LogPage, type RuntimeCode } from "../../shared/schemas/log-center.js"
import { claimDraft, createDraftIndex, expireDraftIndex, trackDraft } from "./log-drafts.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { componentLabels, componentRef } from "./log-component.js"
import { readLogPage } from "./log-page.js"
import { ServiceError } from "../errors.js"

const days = 14
const capacity = 2000
const eventCapacity = 5000
const unavailable = () => new ServiceError("unavailable", "无法读取运行日志，请检查实例目录和磁盘空间。")

// Community has one administrator. This instance history is separate from per-session, live diagnostics.
export class LogCenter {
    private db?: Database.Database
    private cleanup?: NodeJS.Timeout
    private readonly failedTraces = new Set<string | null>()
    private readonly failedEvents = new Set<string | null>()
    private maintenanceFailed = false
    private closed = false

    constructor(private readonly dataDir: string, private readonly now = Date.now) {}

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
            this.maintenanceFailed = false
        } catch { this.maintenanceFailed = true }
    }

    private trim(db: Database.Database, stream: "traces" | "log_events", workspace: string | null) {
        const owner = stream === "traces" ? "json_extract(summary, '$.workspaceId')" : "workspace"
        const limit = stream === "traces" ? capacity : eventCapacity
        db.prepare(`DELETE FROM ${stream} WHERE ${owner} IS ? AND started <= ?`).run(workspace, this.cutoff())
        db.prepare(`DELETE FROM ${stream} WHERE ${owner} IS ? AND seq <=
            (SELECT seq FROM ${stream} WHERE ${owner} IS ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`).run(workspace, workspace, limit)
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
                    this.trim(db, "traces", event.workspaceId)
                }
                db.prepare("INSERT INTO log_events (id, workspace, started, kind, outcome, report) VALUES (?, ?, ?, ?, ?, ?)")
                    .run(event.requestId, event.workspaceId ?? null, event.startedAt, event.kind, event.outcome, JSON.stringify(event))
                this.trim(db, "log_events", event.workspaceId ?? null)
            })()
            this.failedEvents.delete(owner)
        } catch {
            this.failedEvents.add(owner)
        }
    }

    readonly save = (value: AssistantTrace, draft?: string) => {
        let owner = value.workspaceId ?? null
        try {
            if (this.closed) return
            const report = assistantTraceSchema.parse(value)
            const db = this.open()
            db.transaction(() => {
                if (draft && !report.workspaceId) report.workspaceId = trackDraft(db, draft, report.traceId, report.startedAt)
                owner = report.workspaceId ?? null
                const body = JSON.stringify(report)
                if (Buffer.byteLength(body) > (report.workspaceId ? 32_768 : 32_700)) throw unavailable()
                const summary = traceSummarySchema.strip().parse(report)
                db.prepare(`INSERT INTO traces (trace, request, conversation, started, provider, model, outcome, summary, report)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(report.traceId, report.requestId, report.conversationId,
                    report.startedAt, report.provider, report.model, report.outcome, JSON.stringify(summary), body)
                this.trim(db, "traces", report.workspaceId ?? null)
            })()
            this.failedTraces.delete(owner)
        } catch {
            this.failedTraces.add(owner)
        }
    }

    list(workspaceId: string | null, filter: LogFilter, document?: () => WorkspaceDocument): LogPage {
        try {
            const db = this.open()
            const page = db.transaction(() => readLogPage(db, workspaceId, filter, this.cutoff()))()
            const writeFailed = this.maintenanceFailed || this.failedTraces.has(workspaceId) || this.failedEvents.has(workspaceId)
            const components = document ? componentLabels(page.items, document) : {}
            return { ...page, components, days, capacity, eventCapacity, writeFailed }
        } catch {
            throw unavailable()
        }
    }

    read(id: string, workspaceId: string | null) {
        try {
            const row = this.open().prepare<[string, number, string | null], { report: string }>(
                "SELECT report FROM traces WHERE trace = ? AND started > ? AND json_extract(summary, '$.workspaceId') IS ?",
            ).get(id, this.cutoff(), workspaceId)
            if (row) {
                const trace = assistantTraceSchema.parse(JSON.parse(row.report))
                if (trace.traceId === id && (trace.workspaceId ?? null) === workspaceId) return trace
            }
        } catch {
            throw unavailable()
        }
        throw new ServiceError("not_found", "运行日志不存在或已过期。")
    }

    close() {
        this.closed = true
        clearInterval(this.cleanup)
        this.db?.close()
    }
}
