import { isDeepStrictEqual } from "node:util"
import { supportsEdit } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { fieldMeaning, supportsValueFormat } from "../../shared/schemas/workspace-blocks/value-format.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { occupiesCell } from "../../shared/workspace-layout.js"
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
            const visible = doc.components.filter(occupiesCell)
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
    const order = draft.components.filter(occupiesCell).map((item) => item.id)
    for (const action of actions) {
        if (action.kind !== "place") continue
        const index = order.indexOf(action.targetId)
        const anchor = action.anchorId ? order.indexOf(action.anchorId) : -1
        const satisfied = action.position === "start" ? index === 0 : action.position === "end" ? index === order.length - 1
            : action.position === "before" ? index < anchor : index > anchor
        if (!satisfied) return question("这些位置要求无法同时满足，请确认最终的组件顺序。")
    }
    if (isDeepStrictEqual(draft, document)) return { kind: "text" as const, refs: [], text: "当前展示已符合要求，未重复保存。" }
    const args = { mode: "operations", presentation: "live", candidate: { operations } }
    if (!withinToolInputLimit(args)) return question("本轮变更过多，请缩小组件范围。")
    return { kind: "call" as const, tool: "propose_workspace", args }
}
