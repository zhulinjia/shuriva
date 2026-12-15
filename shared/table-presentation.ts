import { planKey } from "./display-plan/document.js"
import type { WorkspaceTableColumn } from "./schemas/workspace-blocks/table.js"

import { describeFormatChanges } from "./schemas/workspace-blocks/table-format.js"
export { tableFormatLabels } from "./schemas/workspace-blocks/table-format.js"

const settings = {
    width: "列宽", order: "顺序", pin: "固定位置", wrap: "换行", align: "对齐", group: "表头分组", hint: "列说明",
} as const

export function columnChanges(before?: WorkspaceTableColumn, after?: WorkspaceTableColumn) {
    const changed = describeFormatChanges(before, after)
    if (planKey(before?.displayPlan) !== planKey(after?.displayPlan)) {
        changed.push(!after?.displayPlan ? "移除显示规则" : !before?.displayPlan ? "新增显示规则" : "修改显示规则")
    }
    if (Boolean(before?.hidden) !== Boolean(after?.hidden)) changed.push(after?.hidden ? "隐藏列" : "显示列")
    for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
        if (before?.[key] !== after?.[key]) changed.push("调整" + settings[key])
    }
    return changed
}
