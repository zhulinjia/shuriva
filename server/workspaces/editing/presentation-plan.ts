import { unchanged } from "./unchanged.js"
import { rowDetailKey } from "../row-detail.js"
import { randomUUID } from "node:crypto"
import { type WorkspaceBindingSource } from "../runtime-validation.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { StructureOperation } from "./schemas/operations.js"
import type { ConcreteEdits } from "./schemas/edit-commands.js"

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
// Reuse the exact projection and constraints. The model never needs to invent a key or re-list columns.
export function compileRowDetail(document: WorkspaceDocument, { actions }: ConcreteEdits, sources: ReadonlyMap<string, WorkspaceBindingSource>) {
    const action = actions.find(item => item.kind === "addRowDetail")
    if (!action || actions.length !== 1) return
    const parent = document.components.find(c => c.id === action.targetId)
    if (parent?.type !== "table" || parent.rowsFrom || parent.subview) return question("请选择普通明细表添加行详情。")
    const query = document.queries.find(q => q.id === parent.queryId)
    const keyField = query && rowDetailKey(sources, query, query)
    if (!query || !keyField) {
        return question("行详情需要表格查询返回已授权的单列主键。请先确认表格和主键字段。")
    }
    const existing = document.components.filter(c => c.type === "detail" && c.rowFrom?.componentId === parent.id)
    const [detail] = existing
    if (detail && (!action.title || action.title === detail.title)) return unchanged()
    if (existing.length > 1) return question("有多个关联的行详情，请指定要改名的详情组件。")
    const operations: StructureOperation[] = detail && action.title
        ? [{ type: "component.update", componentId: detail.id, changes: { title: action.title } }]
        : [{ type: "component.add", component: {
            id: randomUUID(), type: "detail", title: action.title ?? "记录详情", queryId: parent.queryId,
            rowFrom: { componentId: parent.id, keyField },
        } }]
    return { kind: "call" as const, tool: "propose_workspace", args: {
        mode: "operations", presentation: "live", candidate: { operations },
    } }
}
