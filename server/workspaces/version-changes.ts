import { grainLabels } from "../../shared/time-grain.js"
import { rangeKey, rangeLabel } from "../../shared/calendar-days.js"
import { operationChanges, queryBindingChange } from "../../shared/workspace-binding-changes.js"
import { subviewOf } from "../../shared/workspace-subviews.js"
import { describeLayoutChange } from "../../shared/workspace-layout.js"
import { columnChanges, tableFormatLabels as formats } from "../../shared/table-presentation.js"
import { isDeepStrictEqual as same } from "node:util"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { chartTypeNames, type ChartAnalysis, type ChartAppearance, type ChartSeries, type ChartTime } from "../../shared/schemas/workspace-blocks/chart.js"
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
    // A copied label can repeat a fixed window even after its bounds are stripped.
    if (/\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}/u.test(name.normalize("NFKC")) || !/^[\p{L}\p{M}\p{N} _.,，。·—–（）【】、%％/+&-]+$/u.test(name) ||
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
    const binding = queryBindingChange(before, after)
    if (binding) report(binding)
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
    if (!same(before.recordView, after.recordView)) report("调整了记录展示方式")
    if (!same(before.form, after.form)) report("调整了记录操作表单，未执行写入")
    const columns = (items: WorkspaceTableColumn[] = []) => new Map(items.map((column) => [column.field, column]))
    const oldColumns = columns(before.columns)
    const newColumns = columns(after.columns)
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
    if (!same("views" in before && before.views, "views" in after && after.views)) report("修改了表格视图")
    const oldControls = before.controls ?? []
    const newControls = after.controls ?? []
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

function chartTimeChanges(before: ChartTime | undefined, after: ChartTime | undefined, report: Report) {
    if (same(before, after)) return
    if (rangeKey(before?.range) !== rangeKey(after?.range)) {
        report(after?.range?.type === "fixed" ? "调整了自定义时间范围" : "时间范围改为" + rangeLabel(after?.range))
    }
    if (before?.unit !== after?.unit) report(after?.unit ? "时间粒度改为按" + grainLabels[after.unit] + "统计" : "时间粒度改为自动")
    if (before?.fill !== after?.fill) report(after?.fill === "zero" ? "缺失时段改为补零" : "缺失时段改为留空")
}

function seriesChanges(before: ChartSeries[] = [], after: ChartSeries[] = [], report: Report) {
    if (same(before, after)) return
    const previous = new Map(before.map((entry) => [entry.field, entry]))
    const current = new Map(after.map((entry) => [entry.field, entry]))
    const removed = [...previous.keys()].filter((key) => !current.has(key))
    const added = [...current.keys()].filter((key) => !previous.has(key))
    if (removed.length) report("移除指标系列 " + list(removed))
    if (added.length) report("新增指标系列 " + list(added))
    if (!removed.length && !added.length && !same([...previous.keys()], [...current.keys()])) report("调整了指标系列顺序")
    for (const [field, next] of current) {
        const prior = previous.get(field)
        if (!prior || same(prior, next)) continue
        const label = versionLabel(field)
        if (prior.label !== next.label) report(`调整了系列「${label}」的名称`)
        if (!same(prior.format, next.format)) report(`调整了系列「${label}」的数值格式`)
        if (prior.axis !== next.axis) report(`系列「${label}」改用${next.axis === "right" ? "右轴" : "左轴"}`)
        if (prior.mark !== next.mark) report(`调整了系列「${label}」的图形`)
    }
}

function appearanceChanges(before: ChartAppearance = {}, after: ChartAppearance = {}, report: Report) {
    const names = {
        legend: "图例", grid: "网格线", labels: "数据标签", smooth: "曲线平滑",
        height: "图表高度", palette: "配色", unit: "单位文字", xTitle: "横轴标题", yTitle: "纵轴标题",
    } satisfies Record<keyof ChartAppearance, string>
    const keys = Object.keys(names) as (keyof ChartAppearance)[]
    const changed = keys.filter((key) => before[key] !== after[key])
    if (changed.length) report("调整了" + changed.map((key) => names[key]).join("、"))
}

function analysisChanges(before: ChartAnalysis = {}, after: ChartAnalysis = {}, report: Report) {
    if (before.comparison !== after.comparison) {
        report(after.comparison === "year" ? "对比上年同期" : after.comparison === "previous" ? "对比上一周期" : "取消时间对比")
    }
    const names = {
        cumulative: "累计", movingAverage: "移动平均", summary: "汇总", top: "排名", share: "占比",
        target: "目标线", warning: "预警线", anomaly: "异常标记",
    } satisfies Record<Exclude<keyof ChartAnalysis, "comparison">, string>
    const keys = Object.keys(names) as (keyof typeof names)[]
    const changed = keys.filter((key) => before[key] !== after[key])
    if (changed.length) report("调整了" + changed.map((key) => names[key]).join("、"))
}

function scriptChanges(before: Component, after: Component, report: Report) {
    const oldScripts = "transforms" in before ? before.transforms ?? [] : []
    const scripts = "transforms" in after ? after.transforms ?? [] : []
    for (const item of scripts) {
        const prior = oldScripts.find((other) => other.target === item.target)
        if (!same(item, prior)) report(`${prior ? "修改" : "新增"}了「${versionLabel(item.target)}」的组件脚本`)
    }
    for (const item of oldScripts) {
        if (!scripts.some((other) => other.target === item.target)) report(`移除了「${versionLabel(item.target)}」的组件脚本`)
    }
}

type Chart = Extract<Component, { type: "chart" }>

function chartChanges(before: Chart, after: Chart, report: Report) {
    chartTimeChanges(before.time, after.time, report)
    appearanceChanges(before.appearance, after.appearance, report)
    analysisChanges(before.analysis, after.analysis, report)
    seriesChanges(before.series, after.series, report)
    if (before.splitBy !== after.splitBy) report(after.splitBy ? "按 " + versionLabel(after.splitBy) + " 拆分系列" : "取消按维度拆分系列")
    if (before.chartType !== after.chartType) report("改为" + chartTypeNames[after.chartType])
    if (before.xField !== after.xField) report(`横轴改为 ${versionLabel(after.xField)}`)
    if (before.yField !== after.yField) report(`纵轴改为 ${versionLabel(after.yField)}`)
}

function componentChanges(before: Component, after: Component, report: Report) {
    const layoutChange = describeLayoutChange(before, after)
    if (layoutChange) report(layoutChange)
    if (before.type !== after.type) report(`从${components[before.type]}改为${components[after.type]}`)
    if (before.title !== after.title) report(`改名为「${versionLabel(after.title)}」`)
    scriptChanges(before, after, report)
    if (before.type === "placeholder" || after.type === "placeholder") {
        if (before.type === "placeholder" && after.type === "placeholder" &&
            before.description !== after.description) report("更新了组件说明")
        return
    }
    if (("valueFormat" in before || "valueFormat" in after) &&
        !same("valueFormat" in before && before.valueFormat, "valueFormat" in after && after.valueFormat)) report("调整了数值或日期格式")
    if (before.type === "chart" && after.type === "chart" && !same(before.xFormat, after.xFormat)) report("调整了横轴格式")
    if ("fieldLabels" in before || "fieldLabels" in after) {
        const previous = "fieldLabels" in before ? before.fieldLabels : undefined
        const current = "fieldLabels" in after ? after.fieldLabels : undefined
        if (!same(previous, current)) report(current?.length ? "更新了字段显示名" : "恢复原字段显示名")
    }
    if (before.queryId !== after.queryId) report("更换了绑定查询")
    if (before.type === "metric" && after.type === "metric" && before.field !== after.field) {
        report(`指标字段从 ${versionLabel(before.field)} 改为 ${versionLabel(after.field)}`)
    }
    if (before.type === "detail" && after.type === "detail" &&
        !same("rowFrom" in before && before.rowFrom, "rowFrom" in after && after.rowFrom)) report("调整了详情关联")
    if (before.type === "chart" && after.type === "chart") {
        chartChanges(before, after, report)
    }
    if (before.period || after.period) {
        if (before.period?.field !== after.period?.field && after.period) report("时间字段改为" + versionLabel(after.period.field))
        chartTimeChanges(before.period, after.period, report)
    }
    if (before.type === "count" && after.type === "count") {
        if (!same(before.display, after.display)) report("调整了计数卡的显示设置")
        filterChanges(before.filters, after.filters, (item) => report(`计数条件${item}`))
    }
}

function actionChanges(before: WorkspaceDocument, after: WorkspaceDocument, oldComponents: Map<string, Component>,
    newComponents: Map<string, Component>, add: Report) {
    const oldActions = before.actions ?? []
    const newActions = after.actions ?? []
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
}

function layoutChanges(old: Component, item: Component, report: Report) {
    if (!same("kpi" in old ? old.kpi : undefined, "kpi" in item ? item.kpi : undefined)) report("调整了指标分析或明细入口")
    if (!same("sections" in old ? old.sections : undefined, "sections" in item ? item.sections : undefined)) report("调整了详情分组或字段显示")
    if (!same("pageFilters" in old ? old.pageFilters : undefined, "pageFilters" in item ? item.pageFilters : undefined)) report("调整了页面筛选")
    if (!same("panel" in old ? old.panel : undefined, "panel" in item ? item.panel : undefined)) report("调整了分组或页面说明")
}

export function describeVersionChanges(before: WorkspaceDocument, after: WorkspaceDocument): string[] {
    if (same(before, after)) return []
    const changes: string[] = []
    const add = (text: string) => changes.push(text.length <= 240 ? text : text.slice(0, 239).replace(/[\uD800-\uDBFF]$/, "") + "…")
    if (before.title !== after.title) add(`工作台标题从「${versionLabel(before.title)}」改为「${versionLabel(after.title)}」`)
    if (before.description !== after.description) add("更新了工作台说明")
    const oldComponents = new Map(before.components.map((item) => [item.id, item]))
    const newComponents = new Map(after.components.map((item) => [item.id, item]))
    actionChanges(before, after, oldComponents, newComponents, add)
    if (!same([...oldComponents.keys()].filter((id) => newComponents.has(id)), [...newComponents.keys()].filter((id) => oldComponents.has(id)))) {
        add("调整了组件顺序")
    }
    for (const item of before.components) {
        const view = subviewOf(item)
        if (view && !newComponents.has(item.id)) add(`移除「${versionLabel(oldComponents.get(view.ownerId)?.title ?? item.title)}」的明细入口`)
        else if (!newComponents.has(item.id)) add(`移除${components[item.type]}「${versionLabel(item.title)}」`)
    }
    for (const change of operationChanges(before, after)) add(change)
    const oldQueries = new Map(before.queries.map((item) => [item.id, item]))
    const newQueries = new Map(after.queries.map((item) => [item.id, item]))
    for (const item of after.components) {
        const old = oldComponents.get(item.id)
        const view = subviewOf(item)
        if (view && !same(subviewOf(old), view)) {
            add(`「${versionLabel(newComponents.get(view.ownerId)?.title ?? item.title)}」${old ? "调整" : "新增"}明细${view.mode === "drawer" ? "侧边栏" : "弹窗"}`)
            if (!old) continue
        }
        if (!old) {
            add(`新增${components[item.type]}「${versionLabel(item.title)}」`)
            continue
        }
        const report = (change: string) => add(`「${versionLabel(old.title)}」${change}`)
        componentChanges(old, item, report)
        layoutChanges(old, item, report)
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
