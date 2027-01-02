import type Database from "better-sqlite3"
import { LOG_PAGE_SIZE, logEntrySchema, type LogFilter, type LogPage } from "../../shared/schemas/log-center.js"
import { finalizedTrace } from "./agent-log.js"
import { readStoredTrace } from "./schemas/agent-log.js"

type IndexRow = { id: string; kind: string; workspace: string | null }
const index = `WITH entries AS (
    SELECT seq, trace AS id, request, started, 'ai' AS kind, json_extract(summary, '$.workspaceId') AS workspace,
        conversation, provider, model, outcome FROM traces t WHERE json_extract(summary, '$.workspaceId') IS ? AND ${finalizedTrace}
    UNION ALL
    SELECT seq, id, id, started, kind, workspace, NULL, NULL, NULL, outcome FROM log_events WHERE workspace IS ?
)`

function pageKeys(db: Database.Database, scope: string | null, filter: LogFilter, cutoff: number) {
    const clauses = ["started > ?"]
    const bindings: (string | number | null)[] = [scope, scope, cutoff]
    const add = (condition: string, value?: number | string) => {
        if (value === undefined) return
        clauses.push(condition)
        bindings.push(value)
    }
    if (filter.id) {
        clauses.push(`(request = ? OR id = ? OR (kind = 'runtime' AND id IN
            (SELECT id FROM log_events WHERE workspace IS ? AND kind = 'runtime' AND json_extract(report, '$.parentRequestId') = ?)))`)
        bindings.push(filter.id, filter.id, scope, filter.id)
    }
    add("kind = ?", filter.kind)
    add("conversation = ?", filter.conversationId)
    add("provider = ?", filter.provider)
    add("model = ?", filter.model)
    add("outcome = ?", filter.outcome)
    add("started >= ?", filter.from)
    add("started < ?", filter.until)
    // Only a cursor from this view can advance it. The UUID breaks ties across the two sequences.
    const cursor = filter.before ? "WHERE (started, seq, id) < (SELECT started, seq, id FROM filtered WHERE id = ?)" : ""
    if (filter.before) bindings.push(filter.before)
    return db.prepare<unknown[], IndexRow>(`${index}, filtered AS (
        SELECT id, kind, workspace, started, seq FROM entries WHERE ${clauses.join(" AND ")}
    )
        SELECT id, kind, workspace FROM filtered ${cursor}
        ORDER BY started DESC, seq DESC, id DESC LIMIT ?`).all(...bindings, LOG_PAGE_SIZE + 1)
}

// Sort only index columns. Load at most one page of reports in the same read transaction.
export function readLogPage(db: Database.Database, scope: string | null, filter: LogFilter, cutoff: number) {
    const keys = pageKeys(db, scope, filter, cutoff)
    const next = keys.length > LOG_PAGE_SIZE ? keys[LOG_PAGE_SIZE - 1]!.id : null
    const ai = db.prepare<[string], { report: string }>("SELECT report FROM traces WHERE trace = ?")
    const event = db.prepare<[string], { report: string }>("SELECT report FROM log_events WHERE id = ?")
    const items = keys.slice(0, LOG_PAGE_SIZE).map(({ id, kind, workspace }) => {
        const row = (kind === "ai" ? ai : event).get(id)
        if (!row) throw Error("Missing log entry")
        const data = JSON.parse(row.report)
        const entry = logEntrySchema.parse(kind === "ai" ? { ...readStoredTrace(data), kind } : data)
        const key = entry.kind === "ai" ? entry.traceId : entry.requestId
        if (workspace !== scope || key !== id || entry.kind !== kind || (entry.workspaceId ?? null) !== workspace) throw Error("Invalid log index")
        return entry
    })
    const models = db.prepare<unknown[], LogPage["models"][number]>(
        `SELECT DISTINCT provider, model FROM traces t WHERE started > ? AND json_extract(summary, '$.workspaceId') IS ?
            AND ${finalizedTrace} ORDER BY provider, model`,
    ).all(cutoff, scope)
    return { items, next, models }
}
