import { publicRule } from "../protocol-fields.js"
import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { supportsWorkspaceControl } from "../../workspace-controls.js"
import { transformAllowed, transformLimits } from "../browser-transform.js"

type Block = Exclude<z.infer<typeof interactiveDocument>["components"][number], { type: "placeholder" }>

// Each document has a single namespace for page controls and script IDs.
export function validatePageFilters(component: Block, path: (number | string)[],
    context: z.RefinementCtx, pageFilters: Map<string, string>) {
    if (!component.pageFilters) return
    const local = component.type === "table" ? component.controls?.map(c => c.id) : undefined
    const used = new Set(local)
    for (const control of component.pageFilters) {
        const { id, label, operator, valueType, defaultValue } = control
        const specification = JSON.stringify([label, operator, valueType, defaultValue])
        if (component.type === "detail" && component.rowFrom || used.has(id) ||
            pageFilters.has(id) && pageFilters.get(id) !== specification ||
            defaultValue !== undefined && (operator !== "eq" || valueType !== "text") ||
            !supportsWorkspaceControl(operator, valueType)) {
            context.addIssue({ code: "custom", path: [...path, "pageFilters"], ...publicRule("页面筛选必须绑定独立查询的字段，不能与本地控件重名。同一控件的名称、类型、运算和默认值须一致。") })
        }
        used.add(id)
        pageFilters.set(id, specification)
    }
    if (pageFilters.size > 8) context.addIssue({ code: "custom", path: [...path, "pageFilters"], ...publicRule("页面筛选最多 8 项。") })
}

export function validateTransforms(component: Block, query: WorkspaceQuery, path: (number | string)[],
    context: z.RefinementCtx, transformIds: Set<string>) {
    if (!("transforms" in component) || !component.transforms) return
    const targets = new Set<string>()
    for (const binding of component.transforms) {
        if (transformIds.has(binding.id) || transformIds.size >= transformLimits.sources || targets.has(binding.target)
            || !transformAllowed(component, query, binding)) {
            context.addIssue({ code: "custom", path: [...path, "transforms"], message: "脚本与当前组件字段或显示规则不匹配。" })
            break
        }
        targets.add(binding.target)
        transformIds.add(binding.id)
    }
}
