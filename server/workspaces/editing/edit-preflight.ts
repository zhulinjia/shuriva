import { ServiceError } from "../../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding } from "../runtime-validation.js"
import type { WorkspaceBindingSources } from "../runtime-validation.js"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import type { ConcreteEdits } from "./schemas/edit-commands.js"
export function checkScatterBindings(original: WorkspaceDocument, plan: ConcreteEdits, bindings: WorkspaceBindingSources) {
    for (const action of plan.actions) {
        if (action.kind !== "addView" || action.chartType !== "scatter") continue
        if (!original.components.some(c => c.id === action.targetId && c.type === "chart")) continue
        const binding = getWorkspaceComponentBinding(original, action.targetId)
        if (binding.component.type !== "chart") continue
        try {
            validateWorkspaceComponentBinding({ ...binding, component: { ...binding.component, chartType: "scatter" } }, bindings)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.reason !== "workspace_invalid_chart_binding") throw error
            return { kind: "question" as const, text: "散点图需要两个数值字段。请指定横轴和纵轴分别使用哪个数值字段。", options: [] }
        }
    }
}

export function checkDetailBinding(document: WorkspaceDocument, tableId: string, bindings: WorkspaceBindingSources) {
    const detail = document.components.find(c =>
        c.type === "detail" && "rowFrom" in c && c.rowFrom?.componentId === tableId)
    if (!detail) return { kind: "question" as const, text: "请确认需要查看详情的表格。", options: [] }
    try {
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, detail.id), bindings)
    } catch (error) {
        if (!(error instanceof ServiceError)) throw error
        return { kind: "question" as const, text: "这张表的行详情需要可筛选的文本或整数单列主键。请确认字段权限和查询条件。", options: [] }
    }
}
