import { layoutChanges } from "@shared/layout-changes"
import { changedRecordForms, operationChanges, queryBindingChange } from "@shared/workspace-binding-changes"
import { describeLayoutChange } from "@shared/workspace-layout"
import { subviewOf } from "@shared/workspace-subviews"
import { reviewColumns, losesTableSettings } from "./table-edit-review"
import { recordFormChanges } from "./record-form-review"
import { recordLayoutChanges } from "./record-layout-review"
import type { ActionBinding } from "@shared/schemas/action-binding"
import { exportOperation, noteOperation, refundOperation, refundConfirmationLabel } from "@shared/action-operations"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { TaskProgress } from "@shared/schemas/task-progress"
import { countDraftChanges } from "./count-draft-changes"
import { describePeriod, rangeLabel } from "@shared/calendar-days"
import { describeChart, describeFilters, describeGrouping, describeRowsFrom } from "@/components/workspace-blocks/shared/query-description"

export type EditReview = { changes: string[]; layoutPreview?: WorkspaceDocument; apply: () => void; description?: string; progress?: TaskProgress }

// Compare the rest of the document, including the owner, siblings, query bindings and order.
export function leavesSubview(before: WorkspaceDocument, after: WorkspaceDocument, id: string) {
    const child = before.components.find(c => c.id === id)
    if (child?.type !== "table") return true
    const outside = (doc: WorkspaceDocument) => JSON.stringify({
        ...doc, components: doc.components.filter(c => c.id !== id),
        queries: doc.queries.filter(q => q.id !== child.queryId),
    })
    return outside(before) !== outside(after)
}

const operationDetails = {
    [noteOperation.id]: { label: `写入操作「${noteOperation.label}」`, summary: "每次仅可确认修改一条记录。" },
    [exportOperation.id]: { label: `导出操作「${exportOperation.label}」`, summary: "每次导出都需要确认，CSV 文件仅含当前页获准的字段。" },
    [refundOperation.id]: { label: `业务操作「${refundConfirmationLabel}」`, summary: "每次提交都需要确认。沙箱只受理单条申请，不会发生真实退款。" },
} satisfies Record<ActionBinding["operation"], { label: string; summary: string }>

function actionBindings(document: WorkspaceDocument) {
    const actions = document.actions ?? []
    return actions.map((action) => {
        const table = document.components.find(({ id }) => id === action.trigger.componentId)
        const query = table?.type === "table" ? document.queries.find(({ id }) => id === table.queryId) : undefined
        const controls = table?.type === "table" && "controls" in table ? table.controls : undefined
        const period = table?.type === "table" ? table.period : undefined
        return { action, query, controls, period }
    })
}

// A trigger's query can change the target or scope even when the action ID stays the same.
function reviewActionBindings(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const previous = actionBindings(before)
    const current = actionBindings(after)
    const changes: string[] = []
    function describe({ action, query, controls, period }: (typeof current)[number], document: WorkspaceDocument) {
        const table = document.components.find((component) => component.id === action.trigger.componentId)
        const title = table?.type === "table" ? table.title : action.trigger.componentId
        const scope = "keyField" in action ? `按 ${action.keyField} 定位` : "按当前页导出"
        const filters = controls?.length ? `，筛选控件「${controls.map(describeControl).join("、")}」` : ""
        const time = period ? `，统计时段「${describePeriod(period)}」` : ""
        return `表格「${title}」，${scope}，${describeBinding(query, names)}${filters}${time}`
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
    if (changedRecordForms(before, after).length) return true
    if (recordLayoutChanges(before, after).length) return true
    if (losesTableSettings(before, after)) return true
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

function describeBinding(query: WorkspaceQuery | undefined, names: ReadonlyMap<string, string>) {
    if (!query) return "无"
    const source = names.get(query.datasourceId) ?? query.datasourceId
    const binding = `${source} / ${query.table}（${query.fields.join("、")}）`
    return [binding, describeGrouping(query)].filter(Boolean).join(" · ")
}

function componentPeriod(component: WorkspaceDocument["components"][number]) {
    if (component.type === "chart" && component.time?.range) return rangeLabel(component.time.range)
    return describePeriod("period" in component ? component.period : undefined)
}

function describeSettings(component: WorkspaceDocument["components"][number]) {
    if (component.type === "chart") return describeChart(component)
    if (component.type === "count") {
        return [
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

function reviewQueryChanges(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const changes: string[] = []
    const queries = new Map(before.queries.map((query) => [query.id, query]))
    for (const query of after.queries) {
        const prior = queries.get(query.id)
        const title = after.components.filter((c) => c.type !== "placeholder" && c.queryId === query.id).map((c) => c.title).join("、") || query.id
        const target = `${names.get(query.datasourceId) ?? query.datasourceId} / ${query.table}`
        if (!prior) {
            changes.push(`「${title}」新增查询，来源为 ${target}，字段为 ${query.fields.join("、")}，每页 ${query.limit} 条`)
        } else {
            const binding = queryBindingChange(prior, query)
            if (binding) changes.push(`「${title}」${binding}`)
            if (prior.datasourceId !== query.datasourceId || prior.table !== query.table) {
                changes.push(`「${title}」从 ${names.get(prior.datasourceId) ?? prior.datasourceId} / ${prior.table} 改为 ${target}`)
            }
            if (JSON.stringify(prior.fields) !== JSON.stringify(query.fields)) {
                changes.push(`「${title}」字段从 ${prior.fields.join("、")} 改为 ${query.fields.join("、")}`)
            }
            if (prior.limit !== query.limit) changes.push(`「${title}」每页条数从 ${prior.limit} 改为 ${query.limit}`)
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

type ReviewedComponent = WorkspaceDocument["components"][number]
type ReviewedTable = Extract<ReviewedComponent, { type: "table" }>

// Several detail components can share one opening mode and title.
function drilldowns(document: WorkspaceDocument) {
    const views = new Map<string, string>()
    for (const component of document.components) {
        const view = subviewOf(component)
        if (view) views.set(view.ownerId, `${view.mode === "drawer" ? "抽屉" : "弹窗"}「${view.title}」`)
    }
    return views
}

function reviewTable(
    before: WorkspaceDocument, after: WorkspaceDocument, original: ReviewedTable, next: ReviewedTable,
) {
    const changes: string[] = []
    changes.push(...reviewColumns(original.title, original.columns, next.columns))
    const lost = (original.views?.length ?? 0) - (next.views?.length ?? 0)
    if (lost > 0) changes.push(`「${original.title}」将移除 ${lost} 个无法继续使用的视图`)
    const oldBinding = original.rowsFrom
    const newBinding = next.rowsFrom
    if (JSON.stringify(oldBinding) !== JSON.stringify(newBinding)) {
        const from = describeRowsFrom(before, original) || "独立查询"
        const to = describeRowsFrom(after, next) || "独立查询"
        changes.push(from === to
            ? `「${original.title}」的关联定义已变更，请重新核对映射并确认绑定。新旧字段名相同，均为${to}。`
            : `「${original.title}」的关联从${from}改为${to}`)
    }
    const previous = original.controls ?? []
    const current = next.controls ?? []
    if (JSON.stringify(previous) !== JSON.stringify(current)) {
        const from = previous.map(describeControl).join("、") || "无"
        const to = current.map(describeControl).join("、") || "无"
        changes.push(`「${original.title}」筛选控件从「${from}」改为「${to}」`)
    }
    return changes
}

function reviewStatistics(original: ReviewedComponent, next: ReviewedComponent) {
    const changes: string[] = []
    if (original.type === "metric" && next.type === "metric" && original.field !== next.field) {
        changes.push(`「${original.title}」的指标字段从 ${original.field} 改为 ${next.field}`)
    }
    if ((original.type === "metric" || original.type === "chart") && original.type === next.type) {
        if (original.type === "chart" && next.type === "chart" && describeChart(original) !== describeChart(next)) {
            changes.push(`「${original.title}」从「${describeChart(original)}」改为「${describeChart(next)}」`)
        } else if (JSON.stringify(original.fieldLabels) !== JSON.stringify(next.fieldLabels)) {
            changes.push(`「${original.title}」更新了字段显示名`)
        }
    }
    return changes
}

function reviewPageFilters(original: ReviewedComponent, next: ReviewedComponent) {
    const changes: string[] = []
    const priorPage = "pageFilters" in original ? original.pageFilters ?? [] : []
    const currentPage = "pageFilters" in next ? next.pageFilters ?? [] : []
    if (JSON.stringify(priorPage) !== JSON.stringify(currentPage)) {
        const from = priorPage.map(describeControl).join("、") || "无"
        const to = currentPage.map(describeControl).join("、") || "无"
        changes.push(from === to ? `「${original.title}」的页面筛选绑定已更新` :
            `「${original.title}」页面筛选从「${from}」改为「${to}」`)
    }
    return changes
}

function reviewComponents(
    before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>,
    components: ReadonlyMap<string, WorkspaceDocument["components"][number]>,
) {
    const changes: string[] = []
    const queries = new Map(before.queries.map((query) => [query.id, query]))
    const previousViews = drilldowns(before)
    const nextViews = drilldowns(after)
    for (const id of new Set([...previousViews.keys(), ...nextViews.keys()])) {
        const from = previousViews.get(id)
        const to = nextViews.get(id)
        if (from === to) continue
        const owner = components.get(id) ?? before.components.find(component => component.id === id)
        if (owner) changes.push(`「${owner.title}」的下钻明细从${from ?? "未设置"}改为${to ?? "未设置"}`)
    }
    for (const original of before.components) {
        const next = components.get(original.id)
        if (!next || original.type !== next.type) {
            const previous = describeRowsFrom(before, original)
            changes.push(`移除${next ? "原来的" : ""}「${original.title}」${previous ? "，原设置为" + previous : ""}`)
            continue
        }
        const layoutChange = describeLayoutChange(original, next)
        if (layoutChange) changes.push(`「${original.title}」${layoutChange}`)
        if (original.type === "placeholder" && next.type === "placeholder" && original.description !== next.description) {
            changes.push(`「${original.title}」说明改为「${next.description}」`)
        }
        const followsView = original.title === subviewOf(original)?.title && next.title === subviewOf(next)?.title
        if (original.type !== "count" && original.title !== next.title && !followsView) {
            changes.push(`「${original.title}」改名为「${next.title}」`)
        }
        if (original.type === "placeholder" || next.type === "placeholder") continue
        const beforePeriod = componentPeriod(original)
        const afterPeriod = componentPeriod(next)
        if (original.type !== "count" && beforePeriod !== afterPeriod) {
            changes.push(`「${original.title}」的统计时段从「${beforePeriod}」改为「${afterPeriod}」`)
        }
        changes.push(...reviewPageFilters(original, next))
        if (original.queryId !== next.queryId) {
            const from = describeBinding(queries.get(original.queryId), names)
            const to = describeBinding(after.queries.find((query) => query.id === next.queryId), names)
            changes.push(`「${original.title}」的查询从 ${from} 改为 ${to}`)
        }
        changes.push(...reviewStatistics(original, next))
        if (original.type === "table" && next.type === "table") {
            changes.push(...reviewTable(before, after, original, next))
        }
        if (original.type === "detail" && next.type === "detail") {
            const from = describeSettings(original) || "首行"
            const to = describeSettings(next) || "首行"
            if (from !== to) changes.push(`「${original.title}」详情关联从「${from}」改为「${to}」`)
        }
        if (original.type === "count" && next.type === "count") {
            changes.push(...countDraftChanges(original, next).map((change) => `「${original.title}」${change}`))
        }
    }
    return changes
}

export function reviewWorkspaceEdit(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const changes = reviewActionBindings(before, after, names)
    changes.push(...recordFormChanges(before, after, names))
    changes.push(...recordLayoutChanges(before, after))
    if (before.title !== after.title) changes.push(`工作台标题从「${before.title}」改为「${after.title}」`)
    if (before.description !== after.description) changes.push(`工作台说明从「${before.description || "无"}」改为「${after.description || "无"}」`)
    changes.push(...operationChanges(before, after))
    const components = new Map(after.components.map((component) => [component.id, component]))
    changes.push(...layoutChanges(before, after))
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
        const period = componentPeriod(component)
        const settings = [describeSettings(component), period !== describePeriod() && `统计时段「${period}」`].filter(Boolean).join("，")
        if (settings) changes.push(`「${component.title}」${settings}`)
        if (component.type === "table" && "columns" in component) {
            changes.push(...reviewColumns(component.title, [], component.columns))
        }
        const rowsFrom = describeRowsFrom(after, component)
        if (rowsFrom) changes.push(`「${component.title}」${rowsFrom}`)
    }
    changes.push(...reviewComponents(before, after, names, components), ...reviewQueryChanges(before, after, names))
    return changes
}
