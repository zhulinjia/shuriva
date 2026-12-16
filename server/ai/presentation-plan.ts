import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { getWorkspacePrimaryKey, type WorkspaceBindingSource } from "../workspaces/runtime-validation.js"
import { supportsEdit } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { fieldMeaning, supportsValueFormat } from "../../shared/schemas/workspace-blocks/value-format.js"
import { chartLinkTargets, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { chartSchema } from "../../shared/schemas/workspace-blocks/chart.js"
import { panelOrder, occupiesCell } from "../../shared/workspace-layout.js"
import { applyStructure } from "../workspaces/editing/structure.js"
import type { StructureOperation } from "../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { compileViewPlan } from "./view-plan.js"
import { sameChartData } from "./chart-config.js"
import { withinToolInputLimit } from "./workspace-tools.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Action = EditPlan["actions"][number]
type Component = Document["components"][number]

// Only projected keys of already authorized components. Never send column rules, lookup values or row data.
export function formatTargets(document: Document) {
    const entries = document.components.flatMap((item) => {
        if (item.type !== "metric" && item.type !== "chart" && item.type !== "table") return []
        const query = document.queries.find((q) => q.id === item.queryId)
        if (!query) return []
        const fields = item.type === "table" ? query.fields : item.type === "metric" ? [item.field]
            : [item.xField, item.yField, ...(item.series ?? []).map((entry) => entry.field)]
        return [[item.id, fields.map((field) => {
            const series = item.type === "chart" ? item.series?.find((entry) => entry.field === field) : undefined
            const role = item.type === "table" ? "column" : item.type === "chart" && item.xField === field ? "x"
                : series ? "series" : "value"
            const config = item.type === "table" ? item.columns?.find((c) => c.field === field)
                : item.type === "chart" && item.xField === field ? item.xFormat : series ? series.format : item.valueFormat
            const display = config?.format && { format: config.format, currency: config.currency, scale: config.scale,
                precision: config.precision, timeZone: config.timeZone }
            const label = item.type === "table" ? item.columns?.find((c) => c.field === field)?.label
                : series?.label ?? item.fieldLabels?.find((entry) => entry.field === field)?.label
            return { role, ...fieldMeaning(query, field), label, display }
        })] as const]
    })
    const result = Object.fromEntries(entries)
    return Buffer.byteLength(JSON.stringify(result)) <= 40_000 ? result : undefined
}

function question(text: string) {
    return { kind: "question" as const, text, options: [] }
}

function formatOperation(doc: Document, item: Component, action: Extract<Action, { kind: "formatField" }>): StructureOperation | undefined {
    if (!supportsEdit(item, "formatField") || (item.type !== "table" && item.type !== "chart" && item.type !== "metric")) return
    const { role, display } = action
    const query = doc.queries.find((q) => q.id === item.queryId)
    if (role === "series") {
        if (item.type !== "chart" || !query || !action.field || !item.series?.some((s) => s.field === action.field) ||
            !supportsValueFormat(query, action.field, display, true)) return
        const series = item.series.map((s) => s.field === action.field ? { ...s, format: display } : s)
        return { type: "component.update", componentId: item.id, changes: { series } }
    }
    const field = item.type === "table" ? role === "column" && action.field
        : role === "value" ? item.type === "chart" ? item.yField : item.field
            : item.type === "chart" && role === "x" && item.xField
    if (!field || !query || (action.field && action.field !== field) ||
        !supportsValueFormat(query, field, display, role === "value" && item.type === "chart")) return
    if (item.type === "table") {
        if (item.columns?.find((c) => c.field === field)?.dictionary?.length) return
        return { type: "column.format", componentId: item.id, field, display }
    }
    return { type: "component.update", componentId: item.id, changes: role === "x" ? { xFormat: display } : { valueFormat: display } }
}

function operation(doc: Document, item: Component, action: Action, actions: EditPlan["actions"]): StructureOperation | undefined {
    const componentId = item.id
    switch (action.kind) {
        case "rename":
            if (supportsEdit(item, "rename")) return { type: "component.update", componentId, changes: { title: action.title } }
            return
        case "resize":
            if (supportsEdit(item, "resize")) return { type: "layout.update", componentId, width: action.width }
            return
        case "formatField": return formatOperation(doc, item, action)
        case "columnWidth":
            if (item.type !== "table" || !doc.queries.find((q) => q.id === item.queryId)?.fields.includes(action.field)) return
            return { type: "column.width", componentId, field: action.field, width: action.width }
        case "place": {
            if (!supportsEdit(item, "move")) return
            const visible = panelOrder(doc.components.filter(occupiesCell))
            const cells = visible.filter((c) => c.id !== item.id)
            const anchor = cells.findIndex((c) => c.id === action.anchorId)
            const relative = action.position === "before" || action.position === "after"
            if (relative ? anchor < 0 : action.anchorId !== undefined) return
            const target = action.position === "start" ? cells[0] : action.position === "end" ? undefined
                : cells[anchor + (action.position === "after" ? 1 : 0)]
            // A view inserted immediately after its source belongs to the same requested position on replay.
            const index = visible.indexOf(item)
            const sibling = visible[index + 1]
            if (sibling?.type === "chart" && sameChartData(item, sibling) && visible[index + 2] === target &&
                actions.some((a) => a.kind === "addView" && a.targetId === item.id && a.chartType === sibling.chartType &&
                    (!a.position || a.position === "after"))) {
                return { type: "component.move", componentId, beforeId: sibling.id }
            }
            return { type: "component.move", componentId, ...(target && { beforeId: target.id }) }
        }
    }
}

// Reuse the exact projection and constraints. The model never needs to invent a key or re-list columns.
export function compileRowDetail(document: Document, { actions }: EditPlan, sources: ReadonlyMap<string, WorkspaceBindingSource>) {
    const action = actions.find(item => item.kind === "addRowDetail")
    // A planner can express the same edge twice. Only coalesce the explicitly named source.
    const duplicate = actions.length === 2 && actions.some(item => item.kind === "update" &&
        item.aspect === "links" && item.targetId === action?.linkFromId)
    if (!action || (actions.length !== 1 && !duplicate)) return question("请确认要添加行详情的表格和需要联动它的图表。")
    const parent = document.components.find(c => c.id === action.targetId)
    if (parent?.type !== "table" || parent.rowsFrom) return question("请选择普通明细表添加行详情。")
    const query = document.queries.find(q => q.id === parent.queryId)
    const table = query && sources.get(query.datasourceId)?.primaryKeyTables.find(t => t.name === query.table)
    const key = table && getWorkspacePrimaryKey(table)
    if (!query || query.sql || query.groupBy || query.aggregates || query.distinct || !key || !query.fields.includes(key.name)) {
        return question("行详情需要表格查询返回已授权的单列主键。请先确认表格和主键字段。")
    }
    const operations: StructureOperation[] = []
    if (action.linkFromId) {
        const chart = document.components.find(item => item.id === action.linkFromId)
        if (chart?.type !== "chart" || !supportsEdit(chart, "links") ||
            !chartLinkTargets(document, chart).some(item => item.id === parent.id)) {
            return question("这张图无法筛选所选表格，请确认图表和表格使用同一数据源的同一张表。")
        }
        if (!chart.links?.includes(parent.id)) {
            const links = chartSchema.shape.links.unwrap().safeParse([...(chart.links ?? []), parent.id])
            if (!links.success) return question("该图表的联动目标已满，请先移除不需要的联动。")
            operations.push({ type: "component.update", componentId: chart.id, changes: { links: links.data } })
        }
    }
    if (!document.components.some(c => c.type === "detail" && c.rowFrom?.componentId === parent.id)) {
        operations.push({ type: "component.add", component: {
            id: randomUUID(), type: "detail", title: action.title ?? "记录详情", queryId: parent.queryId,
            rowFrom: { componentId: parent.id, keyField: key.name },
        } })
    }
    if (!operations.length) {
        return { kind: "text" as const, refs: [], text: "这张表已有行详情，可以点击行内的查看详情。" }
    }
    return { kind: "call" as const, tool: "propose_workspace", args: {
        mode: "operations", presentation: "live", candidate: { operations },
    } }
}

export function compilePresentation(document: Document, { actions }: EditPlan) {
    const explicit = ["rename", "resize", "formatField", "place", "columnWidth"]
    if (!actions.some((action) => explicit.includes(action.kind))) return
    const destinations = new Set<string>()
    for (const action of actions) {
        if (action.kind !== "place" && action.kind !== "addView" && action.kind !== "copy") continue
        const position = action.kind === "copy" ? "after" : action.position ?? "after"
        const anchor = action.kind === "place" ? action.anchorId : action.targetId
        const key = position === "start" || position === "end" ? position : JSON.stringify([position, anchor])
        if (destinations.has(key)) return question("多个组件要求放在同一位置，请说明期望的先后顺序。")
        destinations.add(key)
    }
    const operations: StructureOperation[] = []
    let draft = document
    for (const action of actions) {
        if (action.kind === "addView" || action.kind === "changeView" || action.kind === "copy") {
            const view = compileViewPlan(draft, { actions: [action] })
            if (!view || view.kind === "question") return question("请确认要使用哪张已有图表。")
            if (view.kind === "text") continue
            operations.push(...view.args.candidate.operations)
        } else {
            if (!("targetId" in action) || !explicit.includes(action.kind)) {
                return question("本次修改同时涉及展示和其他操作。请确认要先完成哪一项。")
            }
            const item = draft.components.find((c) => c.id === action.targetId)
            const op = item && operation(draft, item, action, actions)
            if (!op) return question("当前组件、字段或统计口径不支持这项调整，请确认目标和显示方式。")
            operations.push(op)
        }
        // A step can be a no-op. Replay the full prefix to preserve anchors after preceding moves.
        draft = applyStructure(document, operations) ?? document
    }
    // A later move may invalidate an earlier relative position even with distinct anchors.
    const order = panelOrder(draft.components.filter(occupiesCell)).map((item) => item.id)
    for (const action of actions) {
        if (action.kind !== "place") continue
        const index = order.indexOf(action.targetId)
        const anchor = action.anchorId ? order.indexOf(action.anchorId) : -1
        const satisfied = action.position === "start" ? index === 0 : action.position === "end" ? index === order.length - 1
            : action.position === "before" ? index < anchor : index > anchor
        if (!satisfied && draft.components.some(c => "panel" in c && c.panel)) {
            return question("该位置会拆开分组或标签页。请说明要整体移动哪一组，或先将组件移出分组。")
        }
        if (!satisfied) return question("这些位置要求无法同时满足，请确认最终的组件顺序。")
    }
    if (isDeepStrictEqual(draft, document)) return { kind: "text" as const, refs: [], text: "当前展示已符合要求，未重复保存。" }
    const args = { mode: "operations", presentation: "live", candidate: { operations } }
    if (!withinToolInputLimit(args)) return question("本轮变更过多，请缩小组件范围。")
    return { kind: "call" as const, tool: "propose_workspace", args }
}

// Resolve deterministic edits locally. Only the remaining configuration is delegated to the model.
export function compileComposition(document: Document, plan: EditPlan, sources: ReadonlyMap<string, WorkspaceBindingSource>) {
    const detail = plan.actions.find(a => a.kind === "addRowDetail")
    const concrete = plan.actions.filter(a => ["rename", "resize", "formatField", "place", "columnWidth"].includes(a.kind))
    if (!detail && !concrete.length) return
    const pending = plan.actions.filter(a => a !== detail && !concrete.includes(a) &&
        !(a.kind === "update" && a.aspect === "links" && a.targetId === detail?.linkFromId))
    const tableView = pending.some(a => a.kind === "addView" &&
        document.components.some(item => item.id === a.targetId && item.type === "table"))
    if (!tableView && (pending.some(a => a.kind !== "update") || (!detail && !pending.length))) return
    if (tableView && pending.some(a => a.kind !== "update" && a.kind !== "addView")) {
        return question("请确认新增图表与其他组件调整的顺序。")
    }
    if (pending.some(a => a.kind === "update" && ["appendFields", "query", "binding"].includes(a.aspect))) {
        return question("需要更改查询，请先确认新的字段和数据范围。")
    }
    const operations: StructureOperation[] = []
    const presentation = compilePresentation(document, { actions: concrete })
    if (presentation?.kind === "question") return presentation
    if (presentation?.kind === "call") operations.push(...presentation.args.candidate.operations)
    const row = detail && compileRowDetail(document, { actions: [detail] }, sources)
    if (row?.kind === "question") return row
    if (row?.kind === "call") operations.push(...row.args.candidate.operations)
    if (!operations.length && !pending.length) return row ?? presentation
    if (pending.length) return { kind: "partial" as const, operations, pending: { actions: pending }, concrete: { actions: concrete } }
    return { kind: "call" as const, tool: "propose_workspace", args: {
        mode: "operations", presentation: "live", candidate: { operations },
    } }
}
