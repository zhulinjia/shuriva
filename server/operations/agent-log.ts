import type Database from "better-sqlite3"
import { agentLogSummarySchema, type AgentLogEntry, type AgentLogFilter, type AgentLogSummary } from "../../shared/schemas/agent-log.js"
import { traceSummarySchema } from "../../shared/schemas/assistant-trace.js"
import { LOG_PAGE_SIZE } from "../../shared/schemas/log-center.js"
import type { Storage } from "../storage.js"
import { readStoredEntry, readStoredTrace, storedAgentEntrySchema } from "./schemas/agent-log.js"

export type ExecutionCodec = Pick<Storage, "seal" | "open">

// The ordinary trace remains the only owner of the workspace and retention date.
// First save can reassign that owner without decrypting or copying any entries.
export function createExecutionIndex(db: Database.Database) {
    db.exec(`
        CREATE INDEX IF NOT EXISTS trace_chronology ON traces(started, seq);
        CREATE INDEX IF NOT EXISTS trace_workspace_time ON traces(json_extract(summary, '$.workspaceId'), started, seq);
        CREATE TABLE IF NOT EXISTS agent_runs (
            trace TEXT PRIMARY KEY REFERENCES traces(trace) ON DELETE CASCADE,
            finished INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS agent_entries (
            trace TEXT NOT NULL REFERENCES agent_runs(trace) ON DELETE CASCADE,
            seq INTEGER NOT NULL, encrypted_payload TEXT NOT NULL, PRIMARY KEY(trace, seq)
        ) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS mark_missing_agent_entry AFTER DELETE ON agent_entries
        BEGIN
            UPDATE agent_runs SET incomplete = 1 WHERE trace = OLD.trace AND incomplete = 0;
        END;
    `)
}

// Only a finished report has a business outcome. Legacy reports predate agent_runs.
export const finalizedTrace = "NOT EXISTS (SELECT 1 FROM agent_runs a WHERE a.trace = t.trace AND a.finished = 0)"

export function appendEntry(db: Database.Database, codec: ExecutionCodec, traceId: string, value: AgentLogEntry) {
    const record = storedAgentEntrySchema.parse({ purpose: "agent-execution-entry", traceId, entry: value })
    const payload = codec.seal(record)
    db.prepare("INSERT INTO agent_entries (trace, seq, encrypted_payload) VALUES (?, ?, ?)").run(traceId, record.entry.seq, payload)
}

type Row = { trace: string; summary: string; finished: number | null; incomplete: number }
const summaryQuery = `SELECT t.trace, t.summary, r.finished, coalesce(r.incomplete, json_extract(t.report, '$.incomplete')) AS incomplete
    FROM traces t LEFT JOIN agent_runs r ON r.trace = t.trace`
type Active = ReadonlyMap<string, unknown>

function summaryOf(row: Row, active: Active): AgentLogSummary {
    const summary = traceSummarySchema.parse(JSON.parse(row.summary))
    if (summary.traceId !== row.trace || row.incomplete !== 0 && row.incomplete !== 1) throw Error("Invalid execution index")
    const state = row.finished !== 0 ? "finished" : active.has(row.trace) ? "running" : "interrupted"
    return agentLogSummarySchema.parse({ ...summary, state, detailed: row.finished !== null, incomplete: !!row.incomplete })
}

// Cross-workspace browsing is a separate, administrator-only view. The existing
// workspace list and unassigned trace lookup always require an exact owner.
export function executionPage(db: Database.Database, active: Active, filter: AgentLogFilter, cutoff: number) {
    const where = ["t.started > ?"]
    const params: (string | number)[] = [cutoff]
    function add(condition: string, value?: string | number) {
        if (value === undefined) return
        where.push(condition)
        params.push(value)
    }
    if (filter.scope === "unassigned") where.push("json_extract(t.summary, '$.workspaceId') IS NULL")
    add("json_extract(t.summary, '$.workspaceId') = ?", filter.workspaceId)
    if (filter.id) {
        where.push("(t.request = ? OR t.trace = ?)")
        params.push(filter.id, filter.id)
    }
    add("t.conversation = ?", filter.conversationId)
    add("t.provider = ?", filter.provider)
    add("t.model = ?", filter.model)
    add(`t.outcome = ? AND ${finalizedTrace}`, filter.outcome)
    add("t.started >= ?", filter.from)
    add("t.started < ?", filter.until)
    if (filter.before) {
        // Resolve the key in the same view. An expired, claimed or unrelated cursor cannot skip newer records.
        where.push(`(t.started, t.seq) < (SELECT t.started, t.seq FROM traces t WHERE t.trace = ? AND ${where.join(" AND ")})`)
        params.push(filter.before, ...params)
    }
    const rows = db.prepare<unknown[], Row>(`${summaryQuery} WHERE ${where.join(" AND ")}
        ORDER BY t.started DESC, t.seq DESC LIMIT ?`).all(...params, LOG_PAGE_SIZE + 1)
    const items = rows.slice(0, LOG_PAGE_SIZE).map(row => summaryOf(row, active))
    return { items, next: rows.length > LOG_PAGE_SIZE ? items.at(-1)!.traceId : null }
}

// Bound the page, never the retained history. One large entry is returned whole
// and the next cursor always refers to the last item actually delivered.
const pageBytes = 1024 * 1024
function entryPage(summary: AgentLogSummary, source: Iterable<AgentLogEntry>) {
    const entries: AgentLogEntry[] = []
    let bytes = Buffer.byteLength(JSON.stringify({ summary, entries, next: Number.MAX_SAFE_INTEGER }))
    for (const entry of source) {
        bytes += Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0)
        if (entries.length && (entries.length === LOG_PAGE_SIZE || bytes > pageBytes))
            return { summary, entries, next: entries.at(-1)!.seq }
        entries.push(entry)
    }
    return { summary, entries, next: null }
}

function* readEntries(db: Database.Database, codec: ExecutionCodec | undefined, trace: string, after: number) {
    const rows = db.prepare<[string, number, number], { seq: number; encrypted_payload: string }>(
        "SELECT seq, encrypted_payload FROM agent_entries WHERE trace = ? AND seq > ? ORDER BY seq LIMIT ?",
    ).iterate(trace, after, LOG_PAGE_SIZE + 1)
    for (const row of rows) {
        if (!codec) throw Error("Execution detail protection unavailable")
        const data = readStoredEntry(codec.open(row.encrypted_payload))
        if (data.traceId !== trace || data.entry.seq !== row.seq) throw Error("Invalid execution entry")
        yield data.entry
    }
}

export function executionDetail(db: Database.Database, active: Active, codec: ExecutionCodec | undefined,
    trace: string, cutoff: number, after = 0) {
    const row = db.prepare<[string, number], Row>(`${summaryQuery} WHERE t.trace = ? AND t.started > ?`).get(trace, cutoff)
    if (!row) return
    const summary = summaryOf(row, active)
    if (summary.detailed) return entryPage(summary, readEntries(db, codec, trace, after))
    // A pre-existing trace has only its original public events, never invented details.
    const saved = db.prepare<[string], { report: string }>("SELECT report FROM traces WHERE trace = ?").get(trace)!
    const report = readStoredTrace(JSON.parse(saved.report))
    if (report.traceId !== trace || report.workspaceId !== summary.workspaceId) throw Error("Invalid trace")
    return entryPage(summary, report.events.slice(after, after + LOG_PAGE_SIZE + 1)
        .map((item, i) => ({ ...item, seq: after + i + 1 })))
}
