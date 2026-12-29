import { unchanged } from "./unchanged.js"
import { getWorkspacePrimaryKey } from "../../../shared/datasource-metadata.js"
import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { type WorkspaceBindingSource } from "../runtime-validation.js"
import { supportsEdit } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { panelOrder, occupiesCell } from "../../../shared/workspace-layout.js"
import { applyStructure } from "./structure.js"
import type { StructureOperation } from "./schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { compileViewPlan } from "./view-plan.js"
import { sameChartData } from "./chart-view.js"

type Action = EditPlan["actions"][number]
type Component = WorkspaceDocument["components"][number]

function fieldMeaning(query: WorkspaceDocument["queries"][number], field: string) {
    const aggregate = query.annotations?.measures?.find((item) => item.as === field)
    if (aggregate?.fn === "countRows") return { field, operation: aggregate.fn }
    if (aggregate) return { field, source: aggregate.field, operation: aggregate.fn }
    if (query.timeAxis?.as === field) return { field, source: query.timeAxis.field, operation: query.timeAxis.unit ?? "auto" }
    return { field, source: field, operation: query.annotations?.dimensions?.includes(field) ? "group" : "raw" }
}

// Only public metadata and query semantics from the authorized projection.
export function fieldTargets(document: WorkspaceDocument) {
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
            const label = item.type === "table" ? item.columns?.find((c) => c.field === field)?.label
                : series?.label ?? item.fieldLabels?.find((entry) => entry.field === field)?.label
            return { role, ...fieldMeaning(query, field), label }
        })] as const]
    })
    const result = Object.fromEntries(entries)
    return Buffer.byteLength(JSON.stringify(result)) <= 40_000 ? result : undefined
}

function question(text: string) {
    return { kind: "question" as const, text, options: [] }
}

function operation(doc: WorkspaceDocument, item: Component, action: Action, actions: EditPlan["actions"]): StructureOperation | undefined {
    const componentId = item.id
    switch (action.kind) {
        case "recordEdit":
            if (item.type === "table") return { type: "component.update", componentId, changes: { recordEdit: action.edit } }
            return
        case "tableColumns":
            if (item.type !== "table" || action.part || action.language || !action.columns) return
            return { type: "table.columns", componentId, columns: action.columns }
        case "rename":
            if (supportsEdit(item, "rename")) return { type: "component.update", componentId, changes: { title: action.title } }
            return
        case "resize":
            if (supportsEdit(item, "resize")) return { type: "layout.update", componentId, width: action.width }
            return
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
export function compileRowDetail(document: WorkspaceDocument, { actions }: EditPlan, sources: ReadonlyMap<string, WorkspaceBindingSource>) {
    const action = actions.find(item => item.kind === "addRowDetail")
    if (!action || actions.length !== 1) return
    const parent = document.components.find(c => c.id === action.targetId)
    if (parent?.type !== "table" || parent.rowsFrom) return question("请选择普通明细表添加行详情。")
    const query = document.queries.find(q => q.id === parent.queryId)
    const table = query && sources.get(query.datasourceId)?.primaryKeyTables.find(t => t.name === query.table)
    const key = table && getWorkspacePrimaryKey(table)
    if (!query || !key || query.identity !== key.name) {
        return question("行详情需要表格查询返回已授权的单列主键。请先确认表格和主键字段。")
    }
    if (document.components.some(c => c.type === "detail" && c.rowFrom?.componentId === parent.id)) {
        return unchanged()
    }
    const operations: StructureOperation[] = [{ type: "component.add", component: {
        id: randomUUID(), type: "detail", title: action.title ?? "记录详情", queryId: parent.queryId,
        rowFrom: { componentId: parent.id, keyField: key.name },
    } }]
    return { kind: "call" as const, tool: "propose_workspace", args: {
        mode: "operations", presentation: "live", candidate: { operations },
    } }
}

function placementIssue(draft: WorkspaceDocument, actions: EditPlan["actions"]) {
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
}

export function compilePresentation(document: WorkspaceDocument, { actions }: EditPlan) {
    const explicit = ["rename", "resize", "place", "columnWidth", "tableColumns", "recordEdit"]
    // A shortcut must compile the entire plan. Leave mixed plans intact for a normal proposal.
    if (!actions.some(action => explicit.includes(action.kind)) ||
        actions.some(action => !explicit.includes(action.kind) && !["addView", "changeView", "copy"].includes(action.kind))) return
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
            if (view.kind === "unchanged") continue
            operations.push(...view.args.candidate.operations)
        } else {
            if (!("targetId" in action)) return
            const item = draft.components.find((c) => c.id === action.targetId)
            const op = item && operation(draft, item, action, actions)
            if (!op) return question("当前组件、字段或统计口径不支持这项调整，请确认目标和显示方式。")
            operations.push(op)
        }
        // A step can be a no-op. Replay the full prefix to preserve anchors after preceding moves.
        const replay = applyStructure(document, operations)
        if ("issue" in replay) return question(replay.issue.reason)
        draft = replay.document
    }
    const issue = placementIssue(draft, actions)
    if (issue) return issue
    if (isDeepStrictEqual(draft, document)) return unchanged()
    const args = { mode: "operations", presentation: "live", candidate: { operations } }
    return { kind: "call" as const, tool: "propose_workspace", args }
}

// Resolve deterministic edits locally. Only the remaining configuration is delegated to the model.
export function compileComposition(document: WorkspaceDocument, plan: EditPlan, sources: ReadonlyMap<string, WorkspaceBindingSource>) {
    const detail = plan.actions.find(a => a.kind === "addRowDetail")
    const concrete = plan.actions.filter(a => ["rename", "resize", "place", "columnWidth", "tableColumns"].includes(a.kind))
    if (!detail && !concrete.length) return
    const pending = plan.actions.filter(a => a !== detail && !concrete.includes(a))
    const tableView = pending.some(a => a.kind === "addView" &&
        document.components.some(item => item.id === a.targetId && item.type === "table"))
    if (!tableView && (pending.some(a => a.kind !== "update") || (!detail && !pending.length))) return
    if (tableView && pending.some(a => a.kind !== "update" && a.kind !== "addView")) return
    if (detail && pending.some(a => a.kind === "update" && a.targetId === detail.targetId && ["query", "binding"].includes(a.aspect))) return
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
