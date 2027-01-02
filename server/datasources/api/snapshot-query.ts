import type { WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import type { SourceAccess } from "../../../shared/schemas/source-access.js"
import type { ApiField } from "../../../shared/schemas/api-source.js"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { emptyDatasourcePreferences } from "../../../shared/datasource-metadata.js"
import { allExportFields, snapshotScan, type QueryResultMode, type TableInfo } from "../contracts.js"
import { describeCompiledQuery } from "../query-details.js"
import { compileRead, type ReadOptions } from "../query-read.js"
import { resolveQueryTable } from "../query-binding.js"
import { allowField, policyTable } from "../access-policy.js"
import { invalid } from "./parameters.js"
import { prepareEmpty } from "./snapshot.js"

// Bind the operation before mapping its authorized inputs to the private SQLite file.
// The API driver never accepts a database path, a relation or a SQL write.
export function snapshotQuery(query: WorkspaceQuery, tables: readonly TableInfo[], access?: SourceAccess,
    mode: QueryResultMode = "rows", options: ReadOptions = {}) {
    const base = tables.find(t => t.name === query.table)
    if (!base?.api || !query.api || options.parent || options.rowIdentity) {
        invalid("接口查询需要绑定单个已授权的读取操作。")
    }
    const owner = options.link?.query ?? options.scopeOwner
    if (owner && (!options.snapshotQueries || owner.id !== options.snapshotQueries[0]?.id ||
        owner.api?.revision !== query.api.revision || owner.datasourceId !== query.datasourceId || owner.table !== query.table ||
        query.timeAxis || options.link && options.scopeOwner)) {
        invalid("明细必须绑定同一接口的来源组件。")
    }
    // Before a user selects a point, validate the same single-scan restriction as a live predicate.
    const checkPoint = !owner && options.snapshotQueries && options.snapshotQueries[0]?.id !== query.id
    const { dataset } = resolveQueryTable(query, [base], "rest", [], "", access,
        checkPoint ? { table: query.table } : undefined)
    const used = new Set([...dataset.dependencies.get(query.table) ?? [], ...query.inputs ?? []])
    if (query.timeAxis && !used.has(query.timeAxis.field)) invalid("时间轴应绑定查询中的日期分组字段。")
    // A period can constrain COUNT(*) or a point's private table without being a visible output.
    const period = options.period ?? options.link?.period
    if (period) used.add(period.field)
    for (const peer of options.snapshotQueries ?? []) {
        if (peer.datasourceId !== query.datasourceId || peer.table !== base.name || peer.api?.revision !== query.api.revision) {
            invalid("明细查询需使用同一接口和修订。")
        }
        if (peer.id === query.id) continue
        const related = resolveQueryTable(peer, [base], "rest", [], "", access)
        for (const key of related.dataset.dependencies.get(base.name) ?? []) used.add(key)
        for (const key of peer.inputs ?? []) used.add(key)
    }
    // COUNT(*) may have no physical dependency, but GraphQL needs a nonempty selection.
    if (!used.size) {
        const available = base.columns.filter(c => !access || policyTable(access, base.name).columns.some(f => f.name === c.name))
        const first = available.find(c => base.apiAiFields?.includes(c.name)) ?? available[0]
        if (!first) invalid("没有可读取的接口字段。")
        used.add(first.name)
    }
    const columns = base.columns.filter(c => used.has(c.name))
    const logicalTable = { name: base.name, columns, api: base.api }
    if (columns.length !== used.size) invalid("接口字段已变化，请重新绑定。")
    const fields: ApiField[] = columns.map(({ name, type }) => {
        if (access) allowField(policyTable(access, base.name), name)
        return { key: name, path: [], type: type === "BOOLEAN" ? "boolean" : type === "INTEGER" ? "integer" :
            type === "DOUBLE" ? "number" : "string" }
    })
    const preferences = { ...emptyDatasourcePreferences(), access: { version: 3 as const, tables: [{
        name: base.name, columns: columns.map(c => ({ name: c.name, allowAiValues: false, permissionOrigin: "user" as const })),
    }] } }
    const limit = options.table?.pageSize ?? query.limit
    const local = { ...query, api: undefined }
    const read = {
        table: options.table, chart: options.chart, pageInfo: mode === "rows", period: options.period, evaluatedAt: options.evaluatedAt,
        link: options.link && { ...options.link, query: { ...options.link.query, api: undefined } },
        scopeOwner: options.scopeOwner && { ...options.scopeOwner, api: undefined },
    }
    function statement(table: TableInfo, offset: number, resultMode: QueryResultMode, evaluatedAt?: number,
        exported?: readonly string[], inspect?: (visible: boolean) => void) {
        return compileRead({ id: query.datasourceId, engine: "sqlite", name: query.table, config: { path: "" } },
            { ...local, offset }, { tables: [table], warnings: [] }, preferences, resultMode,
            { ...read, evaluatedAt, pageInfo: resultMode === "rows", [allExportFields]: exported }, inspect)
    }
    function compile(end: number, { start = 0, ordered = false, exported, evaluatedAt = options.evaluatedAt, total = false }: {
        start?: number; ordered?: boolean; exported?: readonly string[]; evaluatedAt?: number; total?: boolean
    } = {}) {
        const offset = total || exported ? 0 : query.offset - start
        return statement({ name: query.table, columns, [snapshotScan]: { start, end, ordered } }, offset,
            total ? "tableTotal" : mode, evaluatedAt, exported)
    }
    function describe(engine: DatasourceEngine) {
        // Only the authorized logical table is visible. Never expose a cache window, path or HTTP input.
        let visible = false
        const sql = statement(logicalTable, query.offset, mode, options.evaluatedAt, undefined, allowed => { visible = allowed })
        return describeCompiledQuery(engine, query, mode, read, sql, visible)
    }
    const sorts = options.table?.sorts ?? (query.orderBy ? [query.orderBy] : dataset.order)
    const filtered = !!(period || dataset.inspection?.predicate || query.filters.length || options.table?.where || options.table?.search)
    return { fields, dataset, limit, compile, describe, sorts, filtered }
}

export async function preflightApi(query: WorkspaceQuery, tables: readonly TableInfo[], access?: SourceAccess,
    signal?: AbortSignal, mode: QueryResultMode = "rows", options?: ReadOptions) {
    const { fields, compile } = snapshotQuery(query, tables, access, mode, options)
    const compiled = compile(0)
    const ready = await prepareEmpty(fields, compiled, signal)
    const outputs = mode === "rows" ? query.fields : ["count"]
    if (ready.columns.length !== outputs.length || ready.columns.some((field, i) => field.name !== outputs[i])) {
        invalid("接口查询输出与组件绑定不一致。")
    }
}
