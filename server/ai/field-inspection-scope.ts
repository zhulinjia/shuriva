import { isApiEngine } from "../../shared/schemas/datasource.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { resolveQueryTable } from "../datasources/query-binding.js"
import type { GenerationScope } from "./generation-sources.js"
import { apiInspection } from "./api-inspection.js"

type Component = WorkspaceDocument["components"][number]
type Table = Extract<Component, { type: "table" }>
type Inspectable = Exclude<Component, { type: "count" | "placeholder" }>

// Only these static facts may be attached to an already visible field. A
// refusal never includes a physical name, predicate, default, or script.
const reasons = {
    sample: "当前字段未获脚本取样授权。",
    source: "该来源不支持字段取值。",
    unavailable: "当前环境未提供字段取值能力。",
    scope: "组件存在关联、时间或行范围限制，不能改查原表全量取值。",
    filter: "查询或组件有限定条件，直接核对原表会超出当前范围。",
    projection: "该输出无法确认为可核对的单表直接投影。",
    hidden: "该字段在当前组件中不可见。",
    grant: "未获该字段的 AI 取值授权。",
    metadata: "当前结构信息不完整，无法核实物理字段。",
} as const

export function unavailable(reason: keyof typeof reasons) {
    return { blockedReason: reasons[reason] }
}

// Use the same projection for discovery, dictionary binding and final checks.
// An unused search control alone does not constrain the original query.
export function inspectionProjection(scope: GenerationScope, query: WorkspaceQuery, table: Table) {
    return project(scope, query, table)
}

// Only reuse the parsed query while building one authorized field catalogue.
// Every component still checks its own period, controls and transform protections.
export function inspectionCatalog(scope: GenerationScope) {
    const bindings = new Map<WorkspaceQuery, ReturnType<typeof resolveQueryTable>>()
    return (query: WorkspaceQuery, component: Inspectable, script = false) => project(scope, query, component, bindings, script)
}

function project(scope: GenerationScope, query: WorkspaceQuery, component: Inspectable,
    bindings?: Map<WorkspaceQuery, ReturnType<typeof resolveQueryTable>>, script = false) {
    const source = scope.bindings.get(query.datasourceId)
    if (source && isApiEngine(source.engine)) return { blockedReason: apiInspection.blockedReason }
    if (!source || !query.sql) return unavailable("source")
    if (!scope.canInspect) return unavailable("unavailable")
    if (query.timeAxis || !script && (component.type !== "table" || query.offset || component.period) ||
        component.type === "table" && (component.rowsFrom || component.form?.standalone) ||
        component.type === "detail" && component.rowFrom || component.type === "chart" && component.time) return unavailable("scope")
    if (!script && query.filters.length || component.type === "table" && component.controls?.some(c => c.defaultValue !== undefined) ||
        component.pageFilters?.some(c => c.defaultValue !== undefined)) return unavailable("filter")
    const binding = bindings?.get(query) ?? resolveQueryTable(query, source.tables, source.engine, source.relations, "", source.access)
    bindings?.set(query, binding)
    const { dataset } = binding
    if (!dataset?.inspection) return unavailable("projection")
    if (!script && dataset.inspection.predicate) return unavailable("filter")
    return { origins: dataset.origins }
}

export function inspectionField(scope: GenerationScope, query: WorkspaceQuery, projection: ReturnType<typeof inspectionProjection>,
    field: string, hidden: boolean) {
    if ("blockedReason" in projection) return projection
    if (hidden) return unavailable("hidden")
    const origin = projection.origins.get(field)
    if (!origin || origin.table !== query.table) return unavailable("projection")
    // An alias that shadows a different physical column is not a trustworthy
    // lookup key, even if both names are individually granted.
    if (origin.field !== field && scope.getDataset(query.datasourceId, query.table)?.columns.some(c => c.name === field))
        return unavailable("projection")
    return origin
}
