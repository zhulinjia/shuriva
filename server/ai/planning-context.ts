import { visibleEdits } from "../../shared/recent-edits.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { canInspect, containingSubview } from "../../shared/workspace-subviews.js"
import { publicPanel } from "./candidate-editor.js"
import { publicRecordView } from "./table-presentation.js"
import { publicAnalysis } from "./chart-config.js"
import { publicChartTime, publicPeriod, publicTimeCaptions } from "./time-projection.js"
import { formatTargets } from "../workspaces/editing/presentation-plan.js"
import { describeSubview } from "./subview-plan.js"
import { visibleEdit, type EditPositions } from "./saved-edit.js"

/** Start from the scope-checked, redacted document. History can refer to existing targets only. */
export function planningContext(visible: WorkspaceDocument, editor?: AssistantTurn["editor"], full = editor?.document ?? visible,
    verifiedEdit?: EditPositions) {
    const roots = visible.components.filter(c => !containingSubview(visible, c))
    const recentEdits = editor?.kind === "saved" ? visibleEdits(editor, visible) : undefined
    const last = recentEdits?.[0]
    const focus = last?.length === 1 && last[0]?.part === "subview" ? { ownerId: last[0].id, part: "subview" } : undefined
    const fields = formatTargets({ ...visible, components: roots })
    const lastSavedEdit = editor?.kind === "saved" && verifiedEdit ? visibleEdit(full, verifiedEdit, roots, fields) : undefined
    return publicTimeCaptions(full, {
        recentEdits, focus,
        ...(lastSavedEdit && { lastSavedEdit }),
        bindings: visible.queries.flatMap(({ id, datasourceId, table }) => {
            const users = roots.filter(c => c.type !== "placeholder" && c.queryId === id)
            return users.length ? [{ queryId: id, sourceId: datasourceId, tableName: table, componentIds: users.map(c => c.id) }] : []
        }),
        capabilities: planningCapabilities(roots, visible),
        ...(fields ? { fields } : { fieldsUnavailable: "字段目录过大，未在此列出。请按 queryId 调用 describe_workspace 核对目标字段。" }),
        actionBindings: visible.actions?.map(({ id, operation, trigger }) => ({
            actionId: id, targetId: trigger.componentId, operation,
        })),
        components: roots.map((item) => ({
            id: item.id, type: item.type, title: item.title, ...(item.type === "chart" && { chartType: item.chartType }),
            ...(item.type === "table" && item.recordView && { recordView: publicRecordView(item.recordView) }),
            ...(item.type === "detail" && item.rowFrom && { rowDetailOf: item.rowFrom.componentId }),
            ...publicPanel(item),
            ...(item.type !== "placeholder" && item.period && { period: publicPeriod(item.period) }),
            ...(item.type === "chart" && item.time && { time: publicChartTime(item.time) }),
            ...(item.type === "chart" && item.splitBy && { splitBy: item.splitBy }),
            ...(item.type === "chart" && item.analysis && { analysis: publicAnalysis(item.analysis) }),
            ...(canInspect(item, visible) && { subview: describeSubview(visible, item.id) }),
        })),
    })
}
