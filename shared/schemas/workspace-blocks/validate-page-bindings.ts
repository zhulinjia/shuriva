import { publicRule } from "../protocol-fields.js"
import { z } from "zod"
import type { interactiveDocument } from "../workspace.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { supportsWorkspaceControl } from "../../workspace-controls.js"
import { transformAllowed } from "../browser-transform.js"

type Block = Exclude<z.infer<typeof interactiveDocument>["components"][number], { type: "placeholder" }>

export const pageFilterIssueSchema = z.strictObject({
    kind: z.enum(["dependent", "duplicate", "conflict", "default", "operator"]),
    indices: z.array(z.int().nonnegative()).optional(),
})

// Each document has a single namespace for page controls and script IDs.
export function validatePageFilters(component: Block, path: (number | string)[],
    context: z.RefinementCtx, pageFilters: Map<string, string>) {
    if (!component.pageFilters) return
    const root = [...path, "pageFilters"]
    function issue(pageFilter: z.infer<typeof pageFilterIssueSchema>, reason: string, ...slot: (number | string)[]) {
        context.addIssue({ code: "custom", path: [...root, ...slot], message: reason, params: { publicReason: reason, pageFilter } })
    }
    if (component.type === "detail" && component.rowFrom && component.pageFilters.length) {
        issue({ kind: "dependent", indices: component.pageFilters.map((_, index) => index) },
            "行详情沿用所属表的选中行，不能独立接收页面筛选。请核实所属表的筛选关联。可移除详情上的 pageFilters，保留所属表和详情。")
        return
    }
    const local = component.type === "table" ? component.controls?.map(c => c.id) : undefined
    const used = new Set(local)
    for (const [index, control] of component.pageFilters.entries()) {
        const { id, label, operator, valueType, defaultValue } = control
        const specification = JSON.stringify([label, operator, valueType, defaultValue])
        if (used.has(id)) issue({ kind: "duplicate" }, "同一组件的页面筛选与本地控件 ID 不能重复。", index, "id")
        if (pageFilters.has(id) && pageFilters.get(id) !== specification)
            issue({ kind: "conflict" }, "同一页面筛选在各接收方的名称、运算、类型和默认值须一致。可引用已有筛选定义。", index)
        if (defaultValue !== undefined && (operator !== "eq" || valueType !== "text"))
            issue({ kind: "default" }, "仅文本等值筛选支持该默认值。", index, "defaultValue")
        if (!supportsWorkspaceControl(operator, valueType))
            issue({ kind: "operator" }, "筛选运算与控件值类型不匹配。", index, "operator")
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
        if (transformIds.has(binding.id) || targets.has(binding.target)
            || !transformAllowed(component, query, binding)) {
            context.addIssue({ code: "custom", path: [...path, "transforms"], message: "脚本与当前组件字段或绑定不匹配。" })
            break
        }
        targets.add(binding.target)
        transformIds.add(binding.id)
    }
}
