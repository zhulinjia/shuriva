import { localDay } from "../../../shared/calendar-days.js"
import { createHash, randomUUID } from "node:crypto"
import type { ApiOperation, ApiReadParams } from "../../../shared/schemas/api-source.js"
import { apiPageResultSchema } from "../../../shared/schemas/api-workspace.js"
import type { WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import type { QueryResultMode, QueryRow, TableInfo } from "../contracts.js"
import type { SourceAccess } from "../../../shared/schemas/source-access.js"
import type { ReadOptions } from "../query-read.js"
import { readCalendar } from "../chart-window.js"
import { InFlight } from "../../in-flight.js"
import { ServiceError } from "../../errors.js"
import { authorize, checkRevision, type Read } from "./reads.js"
import { batchSize, invalid, parameters } from "./parameters.js"
import { projectBatch, projectionLimit, upstream } from "./result.js"
import { ApiSnapshots, SnapshotWriteSkipped, type ApiSnapshot } from "./snapshot.js"
import { snapshotQuery } from "./snapshot-query.js"
import type { ApiStore } from "./store.js"

type Batch = ReturnType<typeof projectBatch>["part"]
type Entry = {
    snapshotId: string
    receivedAt?: number
    evaluatedAt: number
    validity: { active: boolean }
    file: ApiSnapshot; pages: Map<number, Batch>; id: string; session: string
    pending: InFlight<Batch>; batches: number; used: number; readers: number; bytes: number; loaded: number; total?: number
}
export type ApiView = {
    bindingSource: { tables: readonly TableInfo[]; access?: SourceAccess }
    query: WorkspaceQuery; options: ReadOptions; resultMode: QueryResultMode; snapshotId?: string; tablePage?: boolean
    firstOnly?: boolean; purpose?: "total" | "complete"
    session: string; scope: string; automatic: boolean; refresh?: boolean
    params: Pick<ApiReadParams, "inputs">; signal: AbortSignal; check: () => void
}

// Bound accumulated source projections as well as each individual HTTP response.
// 32 concurrent maximum-size API responses, including a page allocation for tiny batches.
const capacity = 32 * projectionLimit
const batchLimit = 512
const lifetime = 5 * 60_000
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url")

function inconsistent(message: string): never {
    throw new ServiceError("upstream_failure", message, "api_snapshot_incomplete")
}

// Never use the sum of cached row counts as a bound. A sparse jump can leave holes.
function available(entry: Entry, next = 0, end = 0, target = Infinity) {
    let part: Batch | undefined
    for (;;) {
        const page = entry.pages.get(next)
        if (!page || part && (page.partial || page.truncated)) break
        if (page.start !== end) inconsistent("接口分页位置已变化，请刷新。")
        part = page
        next++
        end += page.length
        if (page.partial || page.truncated || page.more === false || end >= target) break
    }
    return { part, end, next, complete: part?.more === false }
}

function requireSnapshot(entry: Entry | undefined, id?: string): asserts entry is Entry {
    if (!entry?.validity.active || id !== undefined && entry.snapshotId !== id) {
        throw new ServiceError("invalid_input", "当前快照已失效，请重新读取所属组件。", "api_snapshot_expired")
    }
}

function pageResult(entry: Entry, part: Batch, rows: QueryRow[], limit: number, direct: boolean, view: ApiView) {
    const visible = rows.slice(0, limit)
    const { partial, truncated } = part
    const more = rows.length > limit || (direct && !partial && !truncated ? part.more : false)
    let total: number | undefined
    if (direct && !partial && !truncated) {
        total = entry.total
        if (total === undefined) {
            const full = available(entry)
            if (full.complete) total = full.end
        }
    } else if (!direct && part.more === false && view.resultMode === "rows" && !more && (visible.length || !view.query.offset)) {
        // Filtered, grouped and sorted results only reach their last page after a complete scan.
        total = view.query.offset + visible.length
    }
    const full = available(entry)
    const tail = full.part?.partial || full.part?.truncated || full.complete ? undefined : entry.pages.get(full.next)
    const continuous = full.end + (tail?.start === full.end ? tail.length : 0)
    return apiPageResultSchema.parse({ rows: visible, more, total, partial, truncated, unknownEnd: part.unknownEnd,
        continuous, complete: full.complete, receivedAt: entry.receivedAt, evaluatedDay: localDay(new Date(entry.evaluatedAt)),
        snapshotId: entry.snapshotId, loaded: entry.loaded })
}

export class ApiPageLoader {
    readonly #files: ApiSnapshots
    readonly #entries = new Map<string, Entry>()
    readonly #refreshing = new Map<string, Entry>()
    #bytes = 0
    constructor(private readonly store: ApiStore, private readonly send: Read) {
        this.#files = new ApiSnapshots(store)
    }

    recover() { this.#files.recover() }
    async close() {
        this.prune(() => false)
        await this.#files.close()
    }

    private drop(key: string, entry: Entry) {
        for (const map of [this.#entries, this.#refreshing]) {
            if (map.get(key) !== entry) continue
            map.delete(key)
            entry.validity.active = false
            this.#bytes -= entry.bytes
            entry.file.dispose()
        }
    }

    prune(valid: (session: string) => boolean, sourceId?: string) {
        for (const map of [this.#entries, this.#refreshing]) for (const [key, entry] of map) {
            if (entry.id === sourceId || !valid(entry.session) || !entry.readers && Date.now() - entry.used >= lifetime) {
                this.drop(key, entry)
            }
        }
    }

    private prepare(view: ApiView) {
        const { query, session, params, automatic, options, resultMode, signal } = view
        const id = query.datasourceId
        if (!query.api || !session) invalid("请重新绑定接口。")
        if ((options.link || options.scopeOwner) && !view.snapshotId) invalid("请从当前图表或卡片打开明细。")
        const bound = { ...query, api: query.api }
        const { source, revision, revisions } = this.store.load(id)
        checkRevision(bound, revisions)
        const schema = options.prepared?.schema
        if (!schema || schema.preferences.revision !== revision) invalid("接口配置已变化，请刷新。")
        const plan = snapshotQuery(query, view.bindingSource.tables, view.bindingSource.access, resultMode, options)
        const keys = plan.fields.map(f => f.key)
        const op = authorize({ ...bound, fields: keys }, source.operations.find(o => o.id === query.table), automatic, params)
        const size = batchSize(op)
        // A private detail must use exactly its owner's snapshot. Sort and filter it locally.
        const single = !options.snapshotQueries && plan.sorts.length === 1 && plan.sorts[0]
        const field = single && plan.dataset.origins.get(single.field)?.field
        // An upstream text order cannot guarantee chronological order across UTC offsets.
        const datetime = field && op.fields.some(item => item.key === field && item.format === "datetime")
        this.prune(() => true)
        const identity = [session, view.scope, id, revision, query.table, query.api.revision, keys,
            Object.entries(params.inputs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]
        let sort = field && single && !datetime && op.order?.allowed.includes(field) && plan.dataset.streamable
            ? { field, direction: single.direction } : undefined
        // A complete numeric/boolean projection can be ordered in SQLite.
        // Keep upstream collation for strings and pin any already selected window.
        if (sort && !view.refresh && op.fields.some(f => f.key === field && f.type !== "string" && !f.nullable)) {
            const base = this.#entries.get(digest([...identity, undefined]))
            const ordered = this.#entries.get(digest([...identity, sort]))
            if (base && (view.snapshotId ? base.snapshotId === view.snapshotId : !ordered) && available(base).complete) sort = undefined
        }
        const stream = !options.snapshotQueries && resultMode === "rows" && plan.dataset.streamable && (!plan.sorts.length || !!sort)
        const direct = stream && !plan.filtered
        const request = { inputs: params.inputs, size, sort }
        parameters(op, request)
        const key = digest([...identity, sort])
        const check = () => {
            view.check()
            const current = this.store.load(id)
            checkRevision(bound, current.revisions)
            if (current.revision !== revision) invalid("接口权限已变化，请刷新。")
        }
        check()
        signal.throwIfAborted()
        const current = this.#entries.get(key)
        if (view.snapshotId !== undefined) {
            if (view.refresh || automatic) invalid("复用当前快照时不能自动读取或刷新。")
            requireSnapshot(current, view.snapshotId)
        }
        // Validate before remote I/O, against the same calendar as the selected snapshot.
        const clock = view.refresh ? this.#refreshing.get(key) : current ?? this.#refreshing.get(key)
        plan.compile(0, { evaluatedAt: clock?.evaluatedAt })
        const random = direct && (op.page.kind === "page" || op.page.kind === "offset")
        const batch = random ? Math.floor(query.offset / size) : 0
        const first = batch * size
        // A filtered query needs one extra match to prove the next page exists.
        const target = query.offset + plan.limit + Number(stream && !direct && !view.firstOnly)
        const execute = async (entry: Entry, end: number, fields?: readonly string[]) => {
            const compiled = plan.compile(end, {
                start: fields ? 0 : first, ordered: !!sort, exported: fields, evaluatedAt: entry.evaluatedAt,
            })
            const expected = fields ?? (resultMode === "rows" ? query.fields : ["count"])
            const rows = await entry.file.execute(compiled, signal, expected)
            signal.throwIfAborted()
            check()
            requireSnapshot(entry)
            if (resultMode === "rows") for (const col of plan.dataset.table.columns) {
                if (col.type !== "BOOLEAN") continue
                for (const row of rows) if (row[col.name] != null) row[col.name] = !!row[col.name]
            }
            return rows
        }
        return { source, op, plan, request, key, check, keys, stream, direct, current, batch, first, target, execute }
    }

    exportSnapshot(view: ApiView, snapshotId: string) {
        const { current, check, batch, first, target, execute, stream, direct, plan } = this.prepare({ ...view, snapshotId })
        requireSnapshot(current, snapshotId)
        const full = available(current)
        const page = first ? available(current, batch, first, target) : full
        if (!page.part || page.part.truncated || page.part.partial ||
            !page.complete && (!stream || page.end < target)) invalid("本页数据不完整，请重新读取。")
        const verify = () => {
            view.signal.throwIfAborted()
            check()
            requireSnapshot(current, snapshotId)
        }
        const rows = async (fields?: readonly string[]) => {
            verify()
            if (fields && !full.complete) invalid("尚未取得完整的接口数据，只能导出当前页。")
            const result = await execute(current, fields ? full.end : page.end, fields)
            if (!fields && !page.complete && !direct && result.length <= plan.limit) invalid("本页数据不完整，请重新读取。")
            return fields ? result : result.slice(0, plan.limit)
        }
        return { complete: full.complete, check: verify, rows }
    }

    async read(view: ApiView) {
        const { session, query, signal } = view
        const { source, op, plan, request, key, check, keys, stream, direct, current, batch, first, target, execute } = this.prepare(view)
        const id = query.datasourceId
        const { size } = request
        const candidate = this.#refreshing.get(key)
        const entry: Entry = view.refresh || !current ? candidate ?? {
            file: this.#files.create(plan.fields), snapshotId: randomUUID(), id, session, validity: { active: true },
            // Paging, detail reads and exports retain the original reference time even across midnight.
            evaluatedAt: view.options.evaluatedAt ?? Date.now(),
            pending: new InFlight<Batch>(), pages: new Map(), batches: 0, used: Date.now(), readers: 0, loaded: 0, bytes: 0,
        } : current
        if (entry !== current && !candidate) this.#refreshing.set(key, entry)
        const verify = () => {
            check()
            requireSnapshot(entry)
        }
        const cursor = op.page.kind === "cursor"
        const fill = view.purpose === "complete"
        const fetch = async (batch: number, start: number, previous?: Batch) => {
            signal.throwIfAborted()
            verify()
            return entry.pending.read(String(batch), signal, async shared => {
                // Count a shared request once, including while its SQLite write is pending.
                if (entry.batches >= batchLimit) invalid("读取批次已达上限，请缩小接口查询范围。")
                const values = parameters(op, { ...request, page: cursor ? 1 : batch + 1 }, previous?.cursor)
                entry.batches++
                try {
                    const { data, partial } = await this.send(id, source, op, values, shared, keys)
                    shared.throwIfAborted()
                    verify()
                    return await this.append({ key, entry, op, batch, size, start, keys, shared, verify }, data, partial)
                } catch (error) {
                    entry.batches--
                    throw error
                }
            })
        }
        entry.readers++
        try {
            if (view.purpose && (!view.snapshotId || !view.tablePage || fill && (view.options.link || view.options.scopeOwner))) {
                invalid("请从当前表格重新读取。")
            }
            const unreachable = () => {
                throw new ServiceError("invalid_input", "目标页超出游标读取上限，请缩小接口查询范围。", "api_page_unreachable")
            }
            if (cursor && query.offset >= size * batchLimit) unreachable()
            const countRows = async (end: number) => {
                const count = plan.compile(end, { total: true, evaluatedAt: entry.evaluatedAt })
                const [row] = await entry.file.execute(count, signal, ["count"])
                signal.throwIfAborted()
                verify()
                if (typeof row?.count !== "number" || !Number.isSafeInteger(row.count) || row.count < 0) {
                    upstream("无法核对表格总数，请重新读取。")
                }
                return row.count
            }
            if (view.purpose === "total") {
                const full = available(entry)
                if (!full.complete) invalid("快照不完整，无法核对表格总数。")
                const result = apiPageResultSchema.parse({ rows: [], partial: false, truncated: false,
                    total: await countRows(full.end), snapshotId: entry.snapshotId })
                return { result, current: entry.validity, calendar: undefined }
            }
            const bound = direct && !fill ? target : Infinity
            let cached = fill ? available(entry) : available(entry, batch, first, bound)
            for (;;) {
                const { part, next, end, complete } = cached
                if (cursor && !complete && (direct || !stream || fill) && entry.total !== undefined && !part?.partial && !part?.truncated &&
                    (direct && !fill ? Math.min(target, entry.total) : entry.total) > end + (batchLimit - next) * size) {
                    unreachable()
                }
                if (part) {
                    const incomplete = part.partial || part.truncated
                    if (incomplete && (fill || !direct || current && view.refresh)) {
                        inconsistent("接口返回不完整，请重新读取或缩小范围。")
                    }
                    // Skip SQLite until even an all-matching prefix could satisfy the request.
                    if (complete || !fill && (incomplete || stream && end >= target)) {
                        const rows = await execute(entry, end)
                        if (direct || complete || rows.length > plan.limit || view.firstOnly && rows.length > 0) {
                            const result = pageResult(entry, part, rows, plan.limit, direct, view)
                            // Use the same clock as the SQL, including on a cache hit after midnight.
                            const calendar = view.options.chart && readCalendar(view.options.chart, new Date(entry.evaluatedAt),
                                { query: view.query, tables: view.bindingSource.tables })
                            if (view.tablePage && !direct && complete && result.total === undefined) {
                                try {
                                    result.total = await countRows(end)
                                } catch (error) {
                                    signal.throwIfAborted()
                                    verify()
                                    if (!(error instanceof ServiceError) ||
                                        error.code !== "unavailable" && error.code !== "upstream_failure" && error.code !== "rate_limited") throw error
                                    result.totalFailed = true
                                }
                            }
                            if (this.#refreshing.get(key) === entry) {
                                if (current) {
                                    result.replacedSnapshotId = current.snapshotId
                                    this.drop(key, current)
                                }
                                this.#refreshing.delete(key)
                                this.#entries.set(key, entry)
                            }
                            return { result, current: entry.validity, calendar }
                        }
                    }
                    if (part.more === undefined && (fill || !stream || part.length !== size)) {
                        invalid("接口未提供可靠的分页结束信息，无法确认完整范围。")
                    }
                    if ((fill || !stream) && entry.total !== undefined && entry.total > batchLimit * size) {
                        invalid("完整读取将超过批次上限，请缩小接口查询范围。")
                    }
                }
                if (!entry.pages.has(next)) {
                    if (view.snapshotId && !fill) invalid("当前快照中缺少所需数据，请重新读取。")
                    await fetch(next, end, part)
                }
                signal.throwIfAborted()
                cached = available(entry, next, end, bound)
            }
        } finally {
            entry.used = Date.now()
            if (!--entry.readers && this.#refreshing.get(key) === entry) this.drop(key, entry)
        }
    }

    private async append(
        input: { key: string; entry: Entry; op: ApiOperation; batch: number; size: number; start: number
            keys: string[]; shared: AbortSignal; verify: () => void },
        data: unknown, partial: boolean,
    ) {
        const { key, entry, op, batch, size, start, keys, shared, verify } = input
        const page = projectBatch(op, data, keys, start, size, partial)
        const { part } = page
        if (part.cursor && [...entry.pages.values()].some(p => p.cursor === part.cursor) ||
            entry.total !== undefined && page.total !== entry.total) inconsistent("接口分页信息已变化或重复，请刷新。")
        const bytes = page.bytes + 4096
        if (this.#bytes + bytes > capacity) throw new ServiceError("rate_limited", "接口临时数据较多，请缩小范围或稍后再试。")
        this.#bytes += bytes
        entry.bytes += bytes
        try {
            await entry.file.append(start, page.rows, shared)
        } catch (error) {
            if (error instanceof SnapshotWriteSkipped) {
                if (entry.validity.active) this.#bytes -= bytes
                entry.bytes -= bytes
            } else this.drop(key, entry)
            throw error
        }
        verify()
        if (entry.total !== undefined && entry.total !== page.total) {
            this.drop(key, entry)
            inconsistent("接口分页数量已变化，请刷新。")
        }
        entry.total = page.total
        // A sparse jump may have completed while this write was queued. An empty
        // out-of-range page alone does not contradict an earlier legitimate end.
        if ([...entry.pages].some(([i, prior]) =>
            (i > batch && prior.length > 0 && part.more === false) ||
            (i < batch && part.length > 0 && prior.more === false))) {
            this.drop(key, entry)
            inconsistent("接口分页结束位置已变化，请刷新。")
        }
        entry.receivedAt = Date.now()
        entry.loaded += part.length
        entry.pages.set(batch, part)
        return part
    }
}
