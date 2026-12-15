import { describeWidthChange } from "@shared/workspace-layout"
import { describeColumnStyle, losesTableSettings } from "./table-edit-review"
import { displayEdit } from "./display-feedback"
import { columnChanges, tableFormatLabels as columnFormats } from "@shared/table-presentation"
import type { ActionBinding } from "@shared/schemas/action-binding"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import { countDraftChanges } from "./count-draft-changes"
import { statisticDraftChanges } from "./statistic-draft-changes"
import { describeChart, describeFilters, describeGrouping, describeRowsFrom } from "@/components/workspace-blocks/shared/query-description"

export type EditReview = { changes: string[]; apply: () => void; description?: string }

const operationDetails = {
    "support.note.update": { label: "写入操作「修改客服备注」", summary: "每次仅可确认修改一条记录。" },
    "file.export": { label: "导出操作「导出当前页」", summary: "每次导出都需要确认，CSV 文件仅含当前页获准的字段。" },
    "refund.request": { label: "业务操作「申请退款（沙箱）」", summary: "每次提交都需要确认。沙箱只受理单条申请，不会发生真实退款。" },
} satisfies Record<ActionBinding["operation"], { label: string; summary: string }>

function actionBindings(document: WorkspaceDocument) {
    const actions = document.version === 2 ? document.actions ?? [] : []
    return actions.map((action) => {
        const table = document.components.find(({ id }) => id === action.trigger.componentId)
        const query = table?.type === "table" ? document.queries.find(({ id }) => id === table.queryId) : undefined
        const controls = table?.type === "table" && "controls" in table ? table.controls : undefined
        return { action, query, controls }
    })
}

// A trigger's query can change the target or scope even when the action ID stays the same.
function reviewActionBindings(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const previous = actionBindings(before)
    const current = actionBindings(after)
    const changes: string[] = []
    function describe({ action, query, controls }: (typeof current)[number], document: WorkspaceDocument) {
        const table = document.components.find((component) => component.id === action.trigger.componentId)
        const title = table?.type === "table" ? table.title : action.trigger.componentId
        const scope = action.operation === "file.export" ? "按当前页导出" : `按 ${action.keyField} 定位`
        const filters = controls?.length ? `，筛选控件「${controls.map(describeControl).join("、")}」` : ""
        return `表格「${title}」，${scope}，${describeBinding(query, names)}${filters}`
    }
    for (const item of current) {
        const { label, summary } = operationDetails[item.action.operation]
        const prior = previous.find(({ action }) => action.id === item.action.id && action.operation === item.action.operation)
        if (!prior) changes.push(`新增${label}，${describe(item, after)}。保存后，${summary}`)
        else if (JSON.stringify(prior) !== JSON.stringify(item)) {
            const from = describe(prior, before)
            const to = describe(item, after)
            changes.push(from === to
                ? `${label}的绑定或授权定义已变化，请重新核对。当前目标为${to}。`
                : `${label}的目标从${from}改为${to}。`)
        }
    }
    for (const item of previous) {
        if (!current.some(({ action }) => action.id === item.action.id && action.operation === item.action.operation)) {
            changes.push(`移除${operationDetails[item.action.operation].label}，原目标为${describe(item, before)}。`)
        }
    }
    return changes
}

// A live draft needs explicit confirmation before an existing selection can follow a different mapping.
export function requiresBindingReview(before: WorkspaceDocument, after: WorkspaceDocument) {
    if (losesTableSettings(before, after) && displayEdit(before, after)?.action !== "remove") return true
    if (JSON.stringify(actionBindings(before)) !== JSON.stringify(actionBindings(after))) return true
    return before.components.some((item) => {
        if (!("rowsFrom" in item) || !item.rowsFrom) return false
        const next = after.components.find((component) => component.id === item.id)
        return !next || !("rowsFrom" in next) || JSON.stringify(item.rowsFrom) !== JSON.stringify(next.rowsFrom)
    })
}

function describeControl(control: WorkspaceControl) {
    const { label, field, operator, valueType, defaultValue } = control
    const operators = { contains: "包含", eq: "等于", range: "区间" }
    return `${label}（${field} · ${operators[operator]} · ${valueType}）${defaultValue === undefined ? "" : `默认值「${defaultValue}」`}`
}


function reviewColumns(title: string, previous: WorkspaceTableColumn[] = [], current: WorkspaceTableColumn[] = []) {
    const before = new Map(previous.map((column) => [column.field, column]))
    const after = new Map(current.map((column) => [column.field, column]))
    const changes: string[] = []
    for (const field of new Set([...before.keys(), ...after.keys()])) {
        const prior = before.get(field)
        const next = after.get(field)
        const label = prior?.label ?? field
        const newLabel = next?.label ?? field
        const format = columnFormats[prior?.format ?? "plain"]
        const newFormat = columnFormats[next?.format ?? "plain"]
        const details = []
        if (label !== newLabel) details.push(`标题从「${label}」改为「${newLabel}」`)
        if (format !== newFormat) details.push(`格式从${format}改为${newFormat}`)
        details.push(...describeColumnStyle(prior, next))
        details.push(...columnChanges(prior && { ...prior, rules: undefined, dictionary: undefined },
            next && { ...next, rules: undefined, dictionary: undefined }))
        if (details.length) changes.push(`「${title}」的列「${field}」${details.join("，")}`)
    }
    return changes
}

function describeLookup(lookup: WorkspaceQuery["lookup"]) {
    if (!lookup) return "无"
    return `${lookup.relationId}（${lookup.fields.map(({ field, as }) => `${field} → ${as}`).join("、")}）`
}

function describeBinding(query: WorkspaceQuery | undefined, names: ReadonlyMap<string, string>) {
    if (!query) return "无"
    const source = names.get(query.datasourceId) ?? query.datasourceId
    const binding = `${source} / ${query.table}（${query.fields.join("、")}） · 固定筛选「${describeFilters(query.filters)}」`
    return [binding, describeGrouping(query)].filter(Boolean).join(" · ")
}

function describeSettings(component: WorkspaceDocument["components"][number]) {
    if (component.type === "chart") return describeChart(component)
    if (component.type === "count") {
        const shared = component.filtersFrom
        return [
            shared && `跟随 ${shared.tableId} 的筛选 ${shared.controlIds.join("、")}`,
            component.filters?.length && `卡片专属筛选「${describeFilters(component.filters)}」`,
            component.display && `展示类型 ${component.display.type}`,
        ].filter(Boolean).join("，")
    }
    if (component.type === "table" && "controls" in component && component.controls?.length) {
        return `筛选控件「${component.controls.map(describeControl).join("、")}」`
    }
    if (component.type === "detail" && "rowFrom" in component && component.rowFrom) {
        return `跟随 ${component.rowFrom.componentId}，关联字段 ${component.rowFrom.keyField}`
    }
    return ""
}

export function reviewWorkspaceEdit(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const changes = reviewActionBindings(before, after, names)
    if (before.title !== after.title) changes.push(`工作台标题从「${before.title}」改为「${after.title}」`)
    if (before.description !== after.description) changes.push(`工作台说明从「${before.description || "无"}」改为「${after.description || "无"}」`)
    const queries = new Map(before.queries.map((query) => [query.id, query]))
    const components = new Map(after.components.map((component) => [component.id, component]))
    const previousIds = new Set(before.components.map((component) => component.id))
    const order = before.components.filter((item) => components.has(item.id)).map((item) => item.id)
    const reordered = after.components.filter((item) => previousIds.has(item.id))
    if (reordered.some((item, index) => item.id !== order[index])) changes.push(`组件顺序改为 ${after.components.map((item) => item.title).join("、")}`)
    for (const component of after.components) {
        const prior = before.components.find((item) => item.id === component.id)
        if (prior?.type === component.type) continue
        if (component.type === "placeholder") {
            changes.push(`新增占位组件「${component.title}」`)
            continue
        }
        const binding = after.queries.find((query) => query.id === component.queryId)
        if (!binding) continue
        const data = component.type === "count" ? "计数" : component.type === "metric" ? component.field : binding.fields.join("、")
        changes.push(`新增「${component.title}」，读取 ${names.get(binding.datasourceId) ?? binding.datasourceId} / ${binding.table} 的${data}`)
        const settings = describeSettings(component)
        if (settings) changes.push(`「${component.title}」${settings}`)
        if (component.type === "table" && "columns" in component) {
            changes.push(...reviewColumns(component.title, [], component.columns))
        }
        const rowsFrom = describeRowsFrom(after, component)
        if (rowsFrom) changes.push(`「${component.title}」${rowsFrom}`)
    }
    for (const original of before.components) {
        const next = components.get(original.id)
        if (!next || original.type !== next.type) {
            const previous = describeRowsFrom(before, original)
            changes.push(`移除${next ? "原来的" : ""}「${original.title}」${previous ? "，原设置为" + previous : ""}`)
            continue
        }
        const widthChange = describeWidthChange(original, next)
        if (widthChange) changes.push(`「${original.title}」${widthChange}`)
        if (original.type === "placeholder" && next.type === "placeholder" && original.description !== next.description) {
            changes.push(`「${original.title}」说明改为「${next.description}」`)
        }
        if (original.type !== "count" && original.title !== next.title) changes.push(`「${original.title}」改名为「${next.title}」`)
        if (original.type === "placeholder" || next.type === "placeholder") continue
        if (original.queryId !== next.queryId) {
            const from = describeBinding(queries.get(original.queryId), names)
            const to = describeBinding(after.queries.find((query) => query.id === next.queryId), names)
            changes.push(`「${original.title}」的查询从 ${from} 改为 ${to}`)
        }
        if (original.type === "metric" && next.type === "metric" && original.field !== next.field) {
            changes.push(`「${original.title}」的指标字段从 ${original.field} 改为 ${next.field}`)
        }
        if ((original.type === "metric" || original.type === "chart") && original.type === next.type) {
            changes.push(...statisticDraftChanges(original, next))
            if (original.type === "chart" && next.type === "chart" && describeChart(original) !== describeChart(next)) {
                changes.push(`「${original.title}」从「${describeChart(original)}」改为「${describeChart(next)}」`)
            } else if (JSON.stringify(original.fieldLabels) !== JSON.stringify(next.fieldLabels)) {
                changes.push(`「${original.title}」更新了字段显示名`)
            }
        }
        if (original.type === "table" && next.type === "table") {
            const oldColumns = "columns" in original ? original.columns : undefined
            const newColumns = "columns" in next ? next.columns : undefined
            changes.push(...reviewColumns(original.title, oldColumns, newColumns))
            const lost = ("views" in original ? original.views?.length ?? 0 : 0) - ("views" in next ? next.views?.length ?? 0 : 0)
            if (lost > 0) changes.push(`「${original.title}」将移除 ${lost} 个无法继续使用的视图`)
            const oldBinding = "rowsFrom" in original ? original.rowsFrom : undefined
            const newBinding = "rowsFrom" in next ? next.rowsFrom : undefined
            if (JSON.stringify(oldBinding) !== JSON.stringify(newBinding)) {
                const from = describeRowsFrom(before, original) || "独立查询"
                const to = describeRowsFrom(after, next) || "独立查询"
                changes.push(from === to
                    ? `「${original.title}」的关联定义已变更，请重新核对映射并确认绑定。新旧字段名相同，均为${to}。`
                    : `「${original.title}」的关联从${from}改为${to}`)
            }
            const previous = "controls" in original ? original.controls ?? [] : []
            const current = "controls" in next ? next.controls ?? [] : []
            if (JSON.stringify(previous) !== JSON.stringify(current)) {
                const from = previous.map(describeControl).join("、") || "无"
                const to = current.map(describeControl).join("、") || "无"
                changes.push(`「${original.title}」筛选控件从「${from}」改为「${to}」`)
            }
        }
        if (original.type === "detail" && next.type === "detail") {
            const from = describeSettings(original) || "首行"
            const to = describeSettings(next) || "首行"
            if (from !== to) changes.push(`「${original.title}」详情关联从「${from}」改为「${to}」`)
        }
        if (original.type === "count" && next.type === "count") {
            changes.push(...countDraftChanges(original, next).map((change) => `「${original.title}」${change}`))
            if (JSON.stringify(original.filtersFrom) !== JSON.stringify(next.filtersFrom)) {
                const from = original.filtersFrom ? `${original.filtersFrom.tableId} / ${original.filtersFrom.controlIds.join("、")}` : "无"
                const to = next.filtersFrom ? `${next.filtersFrom.tableId} / ${next.filtersFrom.controlIds.join("、")}` : "无"
                changes.push(`「${original.title}」共享筛选从「${from}」改为「${to}」`)
            }
        }
    }
    for (const query of after.queries) {
        const prior = queries.get(query.id)
        const title = after.components.filter((c) => c.type !== "placeholder" && c.queryId === query.id).map((c) => c.title).join("、") || query.id
        const target = `${names.get(query.datasourceId) ?? query.datasourceId} / ${query.table}`
        if (!prior) {
            changes.push(`「${title}」新增查询，来源为 ${target}，字段为 ${query.fields.join("、")}，每页 ${query.limit} 条`)
        } else {
            if (prior.datasourceId !== query.datasourceId || prior.table !== query.table) {
                changes.push(`「${title}」从 ${names.get(prior.datasourceId) ?? prior.datasourceId} / ${prior.table} 改为 ${target}`)
            }
            if (JSON.stringify(prior.fields) !== JSON.stringify(query.fields)) {
                changes.push(`「${title}」字段从 ${prior.fields.join("、")} 改为 ${query.fields.join("、")}`)
            }
            if (prior.limit !== query.limit) changes.push(`「${title}」每页条数从 ${prior.limit} 改为 ${query.limit}`)
        }
        if ((prior?.offset ?? 0) !== query.offset) changes.push(`「${title}」起始行改为 ${query.offset + 1}`)
        if (JSON.stringify(prior?.orderBy) !== JSON.stringify(query.orderBy)) {
            const order = query.orderBy
            const text = order ? `${order.field} ${order.direction === "asc" ? "升序" : "降序"}` : "默认顺序"
            changes.push(`「${title}」排序改为${text}`)
        }
        if (JSON.stringify(prior?.lookup) !== JSON.stringify(query.lookup)) {
            changes.push(`「${title}」关联从「${describeLookup(prior?.lookup)}」改为「${describeLookup(query.lookup)}」`)
        }
        if (JSON.stringify(prior?.filters ?? []) !== JSON.stringify(query.filters)) {
            changes.push(`「${title}」固定筛选从「${describeFilters(prior?.filters)}」改为「${describeFilters(query.filters)}」`)
        }
        const beforeGrouping = describeGrouping(prior)
        const afterGrouping = describeGrouping(query)
        if (beforeGrouping !== afterGrouping) {
            changes.push(`「${title}」汇总方式从「${beforeGrouping || "无"}」改为「${afterGrouping || "无"}」`)
        }
    }
    for (const query of before.queries) {
        if (!after.queries.some((item) => item.id === query.id)) {
            changes.push(`移除查询「${query.id}」，来源为 ${names.get(query.datasourceId) ?? query.datasourceId} / ${query.table}`)
        }
    }
    return changes
}
