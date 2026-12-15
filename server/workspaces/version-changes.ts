import { columnChanges, tableFormatLabels as formats } from "../../shared/table-presentation.js"
import { isDeepStrictEqual as same } from "node:util"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { changedActionBindings } from "../actions/bindings.js"

type Component = WorkspaceDocument["components"][number]
type Table = Extract<Component, { type: "table" }>
type Report = (change: string) => void

const components = { table: "表格", metric: "指标", detail: "详情", count: "计数卡", chart: "图表", placeholder: "占位组件" }
const operators = { eq: "等于", ne: "不等于", gt: "大于", gte: "大于等于", lt: "小于", lte: "小于等于", contains: "包含", range: "区间" }
const actions = { "file.export": "导出当前页", "refund.request": "申请退款", "support.note.update": "修改客服备注" }

// Only short, plain display names and field names belong in the version list.
export function versionLabel(value: string): string {
    const name = value.trim()
    if (!/^[\p{L}\p{M}\p{N} _.,，。·—–（）【】、%％/+&-]+$/u.test(name) ||
        /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-z0-9_-]{32,}/i.test(name) ||
        /\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_]|bearer\s|api[_ -]?key|secret|password|token|密钥|口令|密码/i.test(name)) {
        return "已隐藏名称"
    }
    return name.length <= 50 ? name : name.slice(0, 49).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function list(fields: string[]) {
    const names = fields.slice(0, 3).map(versionLabel).join("、")
    return fields.length > 3 ? `${names}等 ${fields.length} 项` : names
}

function filterChanges(before: WorkspaceQuery["filters"] = [], after: WorkspaceQuery["filters"] = [], report: Report) {
    const describe = ({ field, operator }: WorkspaceQuery["filters"][number]) => `${versionLabel(field)}（${operators[operator]}）`
    const added = [...after]
    const removed = before.filter((item) => {
        const match = added.findIndex((other) => same(item, other))
        if (match === -1) return true
        added.splice(match, 1)
        return false
    })
    for (const item of removed) {
        const match = added.findIndex((other) => other.field === item.field && other.operator === item.operator)
        if (match === -1) report(`移除 ${describe(item)}`)
        else {
            added.splice(match, 1)
            report(`更新了 ${describe(item)} 的条件值`)
        }
    }
    for (const item of added) report(`新增 ${describe(item)}`)
}

function sort(order: WorkspaceQuery["orderBy"]) {
    return order ? `${versionLabel(order.field)} ${order.direction === "asc" ? "升序" : "降序"}` : "默认顺序"
}

function queryChanges(before: WorkspaceQuery, after: WorkspaceQuery, report: Report) {
    if (before.datasourceId !== after.datasourceId) report("切换了数据源")
    if (before.table !== after.table) report(`数据表从 ${versionLabel(before.table)} 改为 ${versionLabel(after.table)}`)
    if (!same(before.fields, after.fields)) {
        const added = after.fields.filter((field) => !before.fields.includes(field))
        const removed = before.fields.filter((field) => !after.fields.includes(field))
        if (added.length) report(`新增字段 ${list(added)}`)
        if (removed.length) report(`移除字段 ${list(removed)}`)
        if (!added.length && !removed.length) report("重新排列了字段")
    }
    if (before.limit !== after.limit) report(`每页条数从 ${before.limit} 改为 ${after.limit}`)
    if (before.offset !== after.offset) report(`起始行从 ${before.offset + 1} 改为 ${after.offset + 1}`)
    if (!same(before.orderBy, after.orderBy)) report(`排序从 ${sort(before.orderBy)} 改为 ${sort(after.orderBy)}`)
    filterChanges(before.filters, after.filters, (item) => report(`固定筛选${item}`))
    filterChanges(before.having, after.having, (item) => report(`汇总后筛选${item}`))
    if (before.distinct !== after.distinct) report(after.distinct ? "启用去重" : "取消去重")
    if (!same(before.groupBy, after.groupBy)) report(after.groupBy ? `改为按 ${list(after.groupBy)} 分组` : "取消分组")
    if (!same(before.aggregates, after.aggregates)) report("更改了汇总计算")
    if (!same(before.timeBucket, after.timeBucket)) report("更改了日期分组")
    if (!same(before.lookup, after.lookup)) report("调整了关联查询")
}

function tableChanges(before: Table, after: Table, oldFields: string[], newFields: string[], report: Report) {
    const columns = (items: WorkspaceTableColumn[] = []) => new Map(items.map((column) => [column.field, column]))
    const oldColumns = columns("columns" in before ? before.columns : undefined)
    const newColumns = columns("columns" in after ? after.columns : undefined)
    for (const field of new Set([...oldColumns.keys(), ...newColumns.keys()])) {
        // Adding or removing a field is already reported by the query diff.
        if (!oldFields.includes(field) || !newFields.includes(field)) continue
        const prior = oldColumns.get(field)
        const next = newColumns.get(field)
        const from = versionLabel(prior?.label ?? field)
        const to = versionLabel(next?.label ?? field)
        if (prior?.label !== next?.label) report(`列标题从「${from}」改为「${to}」`)
        const oldFormat = formats[prior?.format ?? "plain"]
        const newFormat = formats[next?.format ?? "plain"]
        if (oldFormat !== newFormat) report(`「${to}」从${oldFormat}改为${newFormat}`)
        for (const change of columnChanges(prior, next)) report(`「${to}」${change}`)
    }
    if (!same("computed" in before && before.computed, "computed" in after && after.computed)) report("修改了计算列")
    if (!same("views" in before && before.views, "views" in after && after.views)) report("修改了表格视图")
    const oldControls = "controls" in before ? before.controls ?? [] : []
    const newControls = "controls" in after ? after.controls ?? [] : []
    for (const control of oldControls) {
        if (!newControls.some((item) => item.id === control.id)) report(`移除筛选控件「${versionLabel(control.label)}」`)
    }
    for (const control of newControls) {
        const prior = oldControls.find((item) => item.id === control.id)
        if (!same(prior, control)) {
            const label = versionLabel(control.label)
            report(`${prior ? "调整" : "新增"}筛选控件「${label}」，按 ${versionLabel(control.field)}（${operators[control.operator]}）筛选`)
        }
    }
    if (!same("rowsFrom" in before && before.rowsFrom, "rowsFrom" in after && after.rowsFrom)) report("更改了表格关联")
}

function componentChanges(before: Component, after: Component, report: Report) {
    if (before.type !== after.type) report(`从${components[before.type]}改为${components[after.type]}`)
    if (before.title !== after.title) report(`改名为「${versionLabel(after.title)}」`)
    if (before.type === "placeholder" || after.type === "placeholder") {
        if (before.type === "placeholder" && after.type === "placeholder" &&
            before.description !== after.description) report("更新了组件说明")
        return
    }
    if (before.queryId !== after.queryId) report("更换了绑定查询")
    if (before.type === "metric" && after.type === "metric" && before.field !== after.field) {
        report(`指标字段从 ${versionLabel(before.field)} 改为 ${versionLabel(after.field)}`)
    }
    if (before.type === "detail" && after.type === "detail" &&
        !same("rowFrom" in before && before.rowFrom, "rowFrom" in after && after.rowFrom)) report("调整了详情关联")
    if (before.type === "chart" && after.type === "chart") {
        if (before.chartType !== after.chartType) report(after.chartType === "line" ? "改为折线图" : "改为柱状图")
        if (before.xField !== after.xField) report(`横轴改为 ${versionLabel(after.xField)}`)
        if (before.yField !== after.yField) report(`纵轴改为 ${versionLabel(after.yField)}`)
    }
    if (before.type === "count" && after.type === "count") {
        if (!same(before.display, after.display)) report("调整了计数卡的显示设置")
        filterChanges(before.filters, after.filters, (item) => report(`计数条件${item}`))
        if (!same(before.filtersFrom, after.filtersFrom)) report("更改了共享筛选")
    }
}

export function describeVersionChanges(before: WorkspaceDocument, after: WorkspaceDocument): string[] {
    if (same(before, after)) return []
    const changes: string[] = []
    const add = (text: string) => changes.push(text.length <= 240 ? text : text.slice(0, 239).replace(/[\uD800-\uDBFF]$/, "") + "…")
    if (before.title !== after.title) add(`工作台标题从「${versionLabel(before.title)}」改为「${versionLabel(after.title)}」`)
    if (before.description !== after.description) add("更新了工作台说明")
    const oldComponents = new Map(before.components.map((item) => [item.id, item]))
    const newComponents = new Map(after.components.map((item) => [item.id, item]))
    const oldActions = before.version === 2 ? before.actions ?? [] : []
    const newActions = after.version === 2 ? after.actions ?? [] : []
    for (const item of oldActions) {
        if (!newActions.some((next) => next.id === item.id && next.operation === item.operation)) {
            const name = oldComponents.get(item.trigger.componentId)?.title ?? "表格"
            add(`「${versionLabel(name)}」移除操作「${actions[item.operation]}」`)
        }
    }
    for (const { action } of changedActionBindings(after, before)) {
        const prior = oldActions.some((old) => old.id === action.id && old.operation === action.operation)
        const name = newComponents.get(action.trigger.componentId)?.title ?? "表格"
        add(`「${versionLabel(name)}」${prior ? "重新绑定" : "新增"}操作「${actions[action.operation]}」`)
    }
    if (!same([...oldComponents.keys()].filter((id) => newComponents.has(id)), [...newComponents.keys()].filter((id) => oldComponents.has(id)))) {
        add("调整了组件顺序")
    }
    for (const item of before.components) {
        if (!newComponents.has(item.id)) add(`移除${components[item.type]}「${versionLabel(item.title)}」`)
    }
    const oldQueries = new Map(before.queries.map((item) => [item.id, item]))
    const newQueries = new Map(after.queries.map((item) => [item.id, item]))
    for (const item of after.components) {
        const old = oldComponents.get(item.id)
        if (!old) {
            add(`新增${components[item.type]}「${versionLabel(item.title)}」`)
            continue
        }
        const report = (change: string) => add(`「${versionLabel(old.title)}」${change}`)
        componentChanges(old, item, report)
        if (old.type === "table" && item.type === "table") {
            tableChanges(old, item, oldQueries.get(old.queryId)?.fields ?? [], newQueries.get(item.queryId)?.fields ?? [], report)
        }
    }
    for (const query of before.queries) {
        if (!newQueries.has(query.id)) add(`移除数据表 ${versionLabel(query.table)} 的查询`)
    }
    for (const query of after.queries) {
        const prior = oldQueries.get(query.id)
        const target = after.components.find((item) => item.type !== "placeholder" && item.queryId === query.id)
        const name = versionLabel(target?.title ?? query.table)
        if (!prior) add(`「${name}」新增查询，读取 ${versionLabel(query.table)}，每页 ${query.limit} 条`)
        else queryChanges(prior, query, (change) => add(`「${name}」${change}`))
    }
    if (!changes.length) add("更新了工作台配置")
    if (changes.length > 40) changes.splice(39, changes.length - 39, `另有 ${changes.length - 39} 项修改`)
    return changes
}
