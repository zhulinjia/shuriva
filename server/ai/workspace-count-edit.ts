import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { periodTitle } from "../../shared/calendar-days.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { ServiceError } from "../errors.js"
import { countEditSchema } from "./schemas/model-output.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

export function prepareCountEdit(current: WorkspaceDocument | null, id: string) {
    if (!current) throw new ServiceError("invalid_input", "请先打开带有计数卡的工作台。")
    const component = current.components.find((item) => item.id === id)
    if (component?.type !== "count" || containingSubview(current, component)) {
        throw new ServiceError("invalid_input", "请选择当前工作台的独立计数卡后重试。")
    }
    const query = current.queries.find((item) => item.id === component.queryId)
    if (!query) throw new ServiceError("invalid_input", "所选计数卡缺少查询绑定。")

    return { current, component, query }
}

export function applyCountEdit(
    target: ReturnType<typeof prepareCountEdit>,
    candidate: unknown,
): { document: WorkspaceDocument } | { issues: WorkspaceDraftIssue[] } {
    const parsed = countEditSchema.safeParse(candidate)
    if (!parsed.success) {
        return { issues: [{ code: "invalid_document", path: [], message: "仅可更新选中卡片的 title、kpi、display、period 和 filters。请核对属性类型。" }] }
    }
    const { display, kpi, period, ...changes } = parsed.data
    const { current, component } = target
    const updated = { ...component, ...changes }
    if (period !== undefined && !changes.title) updated.title = periodTitle(component, period)
    if (period === null) delete updated.period
    else if (period) updated.period = period
    if (kpi === null) delete updated.kpi
    else if (kpi) updated.kpi = { ...component.kpi, ...kpi }
    if (display === null) delete updated.display
    else if (display !== undefined) updated.display = display
    return { document: { ...current, components: current.components.map((item) => item.id === component.id ? updated : item) } }
}
