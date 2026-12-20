import { visibleEdits } from "../../shared/recent-edits.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { canInspect, containingSubview } from "../../shared/workspace-subviews.js"
import { publicRecordView } from "./candidates.js"
import { publicAnalysis } from "./chart-config.js"
import { publicChartTime, publicPeriod, publicTimeCaptions } from "./time-projection.js"
import { formatTargets } from "./presentation-plan.js"
import { describeSubview } from "./subview-plan.js"

/** Start from the scope-checked, redacted document. History can refer to existing targets only. */
export function planningContext(visible: WorkspaceDocument, editor?: AssistantTurn["editor"]) {
    const roots = visible.components.filter(c => !containingSubview(visible, c))
    const recentEdits = editor?.kind === "saved" ? visibleEdits(editor, visible) : undefined
    const last = recentEdits?.[0]
    const focus = last?.length === 1 && last[0]?.part === "subview" ? { ownerId: last[0].id, part: "subview" } : undefined
    return publicTimeCaptions(visible, {
        recentEdits, focus,
        capabilities: planningCapabilities(roots, visible), fields: formatTargets({ ...visible, components: roots }),
        actionBindings: visible.actions?.map(({ id, operation, trigger }) => ({
            actionId: id, targetId: trigger.componentId, operation,
        })),
        components: roots.map((item) => ({
            id: item.id, type: item.type, title: item.title, ...(item.type === "chart" && { chartType: item.chartType }),
            ...(item.type === "table" && item.recordView && { recordView: publicRecordView(item.recordView) }),
            ...(item.type === "detail" && item.rowFrom && { rowDetailOf: item.rowFrom.componentId }),
            ...(item.type !== "placeholder" && item.panel && { panel: {
                id: item.panel.id, title: item.panel.title, mode: item.panel.mode, tab: item.panel.tab,
            } }),
            ...(item.type !== "placeholder" && item.period && { period: publicPeriod(item.period) }),
            ...(item.type === "chart" && item.time && { time: publicChartTime(item.time) }),
            ...(item.type === "chart" && item.splitBy && { splitBy: item.splitBy }),
            ...(item.type === "chart" && item.analysis && { analysis: publicAnalysis(item.analysis) }),
            ...(canInspect(item, visible) && { subview: describeSubview(visible, item.id) }),
        })),
    })
}
