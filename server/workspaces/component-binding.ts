import { containingSubview, subviewIssue, subviewOf } from "../../shared/workspace-subviews.js"
import { isDeepStrictEqual } from "node:util"
import { chartLinkBudget, isPlainRowsQuery, WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { reservedConditions } from "../../shared/schemas/workspace-blocks/table-views.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { invalidParams } from "../datasources/filter-values.js"
import type { Period } from "../../shared/schemas/time-range.js"

type DataComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type InteractiveTable = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type RowBinding = { keyField: string; tableQuery: WorkspaceQuery; linkFilters: number }
type ParentBinding = { period?: Period; query: WorkspaceQuery; controls?: WorkspaceControl[]; rowsFrom: NonNullable<InteractiveTable["rowsFrom"]> }
export type ComponentBinding = {
    component: DataComponent
    query: WorkspaceQuery
    controls?: WorkspaceControl[]
    row?: RowBinding
    parent?: ParentBinding
    opensPointDetail?: boolean
    conditionCount?: number
    period?: Period
    metricOwner?: WorkspaceQuery
}

export function getFixedRowFilters(query: WorkspaceQuery, row: RowBinding): WorkspaceQuery["filters"] {
    if (row.tableQuery.id === query.id || isDeepStrictEqual(row.tableQuery.filters, query.filters)) return query.filters
    return [...row.tableQuery.filters, ...query.filters]
}

function boundQuery(document: WorkspaceDocument, queryId: string): WorkspaceQuery {
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("invalid_input", "组件绑定的查询不存在。", "workspace_invalid_query")
    return query
}

function bindFilteredQuery(component: DataComponent, query: WorkspaceQuery, reserved: number, controls?: WorkspaceControl[],
    period = component.period): ComponentBinding {
    if ("pageFilters" in component && component.pageFilters) controls = [...(controls ?? []), ...component.pageFilters]
    const dates = (period ? 2 : 0) + (component.type === "chart" && component.time?.range ? 2 : 0)
    const conditionCount = reservedConditions(query.filters.length + reserved + dates, controls)
    if (conditionCount > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError(
            "invalid_input",
            `固定条件、筛选控件和选点条件合计最多可用 ${WORKSPACE_QUERY_FILTER_LIMIT} 项条件。请减少筛选条件。`,
            "workspace_invalid_control_binding",
        )
    }
    return { component, query, controls, conditionCount, period }
}

export function invalidRowsBinding(): never {
    throw new ServiceError("invalid_input", "关联列表绑定不可用或关系已变更，请核对父表、子表和关联字段后重新绑定。", "workspace_invalid_rows_binding")
}

function bindCardDetail(document: WorkspaceDocument, component: DataComponent, query: WorkspaceQuery, ownerId: string) {
    const card = document.components.find(c => c.id === ownerId)
    if (card?.type !== "count" && card?.type !== "metric") invalidParams("找不到明细所属卡片。")
    const base = boundQuery(document, card.queryId)
    const filters = [...base.filters, ...(card.type === "count" ? card.filters ?? [] : []),
        ...query.filters, ...(component.type === "count" ? component.filters ?? [] : [])]
    const local = component.type === "table" ? component.controls ?? [] : []
    const controls = [...(card.pageFilters ?? []), ...local]
    if (new Set(controls.map(c => c.id)).size !== controls.length) invalidParams("明细控件和卡片筛选不能重名。")
    return bindFilteredQuery(component, { ...query, filters }, 0, controls, card.period)
}

export function getWorkspaceComponentBinding(document: WorkspaceDocument, componentId: string): ComponentBinding {
    const binding = componentBinding(document, componentId)
    const view = containingSubview(document, binding.component)
    const owner = view && document.components.find(item => item.id === view.ownerId)
    if (owner && owner.type !== "placeholder") {
        const query = boundQuery(document, owner.queryId)
        if (query.metricId) binding.metricOwner = query
    }
    return binding
}

function componentBinding(document: WorkspaceDocument, componentId: string): ComponentBinding {
    const component = document.components.find((item) => item.id === componentId)
    if (!component || component.type === "placeholder") throw new ServiceError("not_found", "没有可查询的工作台组件。")
    const query = boundQuery(document, component.queryId)
    const view = subviewOf(component)
    if (view && subviewIssue(document, componentId)) invalidParams("子视图归属无效。")
    if (view?.event === "inspect") return bindCardDetail(document, component, query, view.ownerId)
    const related = component.type === "table" && component.rowsFrom
    const shared = document.components.some((item) => item.type !== "placeholder" && item.id !== componentId &&
        item.queryId === query.id && (related || (item.type === "table" && item.rowsFrom)))
    if (shared) invalidRowsBinding()
    const linkFilters = chartLinkBudget(document, component.type === "detail" && component.rowFrom ? component.rowFrom.componentId : component.id)
    if (component.type === "table") {
        const { rowsFrom } = component
        const binding = bindFilteredQuery(component, query, rowsFrom ? 0 : linkFilters, component.controls)
        if (!rowsFrom) return binding
        const table = document.components.find((item) => item.id === rowsFrom.componentId)
        if (table?.type !== "table" || table.rowsFrom) invalidRowsBinding()
        const parent = boundQuery(document, table.queryId)
        if (parent.datasourceId !== query.datasourceId || parent.table === query.table || !parent.fields.includes(rowsFrom.keyField) ||
            !isPlainRowsQuery(parent) || !isPlainRowsQuery(query)) {
            invalidRowsBinding()
        }
        // The parent key and controls are applied inside the EXISTS subquery.
        const { controls } = bindFilteredQuery(table, parent, 0, table.controls)
        return { ...binding, parent: { query: parent, controls, rowsFrom, period: table.period } }
    }
    if (component.type === "count") {
        const countQuery = { ...query, filters: [...query.filters, ...(component.filters ?? [])] }
        return bindFilteredQuery(component, countQuery, linkFilters)
    }
    if (component.type === "chart") {
        const opensPointDetail = document.components.some(child => subviewOf(child)?.ownerId === component.id)
        return { ...bindFilteredQuery(component, query, linkFilters), opensPointDetail }
    }
    if (component.type !== "detail" || !component.rowFrom) return bindFilteredQuery(component, query, linkFilters)

    const { componentId: tableId, keyField } = component.rowFrom
    const table = document.components.find((item) => item.id === tableId)
    if (table?.type !== "table" || ("rowsFrom" in table && table.rowsFrom)) {
        throw new ServiceError("invalid_input", "行详情必须绑定到同一工作台中的表格。", "workspace_invalid_row_binding")
    }
    const tableQuery = boundQuery(document, table.queryId)
    if ([tableQuery, query].some((item) => item.sql || item.distinct || item.groupBy?.length || item.aggregates?.length || item.timeBucket)) {
        throw new ServiceError("invalid_input", "行详情必须绑定到能按主键定位的原始记录。", "workspace_invalid_row_binding")
    }
    if (tableQuery.datasourceId !== query.datasourceId || tableQuery.table !== query.table || !tableQuery.fields.includes(keyField)) {
        throw new ServiceError("invalid_input", "行详情和表格必须查询同一张表，并由表格返回行主键。", "workspace_invalid_row_binding")
    }
    return { component, query, period: table.period, row: { keyField, tableQuery, linkFilters } }
}
