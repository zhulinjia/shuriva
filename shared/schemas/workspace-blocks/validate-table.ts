import { publicRule } from "../protocol-fields.js"
import type { z } from "zod"
import type { interactiveDocument } from "../workspace.js"
import type { WorkspaceQuery } from "../workspace-query.js"
import { reservedConditions, validateViewReferences } from "./table-views.js"
import { bindingIssue } from "./validate-record.js"
import { supportsWorkspaceControl } from "../../workspace-controls.js"

type Table = Extract<z.infer<typeof interactiveDocument>["components"][number], { type: "table" }>

export function validateTableControls(component: Table, path: (string | number)[], context: z.RefinementCtx) {
    if (component.controls) {
        const controls = component.controls
        if (new Set(controls.map((control) => control.id)).size !== controls.length) {
            context.addIssue({ code: "custom", path: [...path, "controls"], ...publicRule("Duplicate control IDs", "同一组件的控件 id 必须唯一。") })
        }
        const ranged = new Set<string>()
        for (const [controlIndex, { operator, field, valueType, defaultValue }] of controls.entries()) {
            if (operator === "range") {
                if (ranged.has(field)) context.addIssue({ code: "custom", path: [...path, "controls", controlIndex],
                    ...publicRule("同一字段的范围控件已包含起始值和结束值，请合并为一个控件。") })
                ranged.add(field)
            }
            if (defaultValue !== undefined && (operator !== "eq" || valueType !== "text")) {
                context.addIssue({ code: "custom", path: [...path, "controls", controlIndex, "defaultValue"], ...publicRule("初始值仅适用于文本等值筛选。") })
            }
            if (!supportsWorkspaceControl(operator, valueType)) {
                context.addIssue({
                    code: "custom",
                    path: [...path, "controls", controlIndex, "operator"],
                    ...publicRule("Operator is not supported for the control value type", "筛选操作与字段类型不兼容。"),
                })
            }
        }
    }
}

export function validateTableDisplay(component: Table, query: WorkspaceQuery, path: (string | number)[],
    context: z.RefinementCtx, linkConditions: number) {
    for (const [index, { field }] of (component.columns ?? []).entries()) {
        if (!query.fields.includes(field)) {
            context.addIssue(bindingIssue([...path, "columns", index, "field"], "output_field", "列展示只能绑定该表格已有的查询输出字段。"))
        }
    }
    if (!validateViewReferences(component.views, query.fields, reservedConditions(reservedConditions(query.filters.length + linkConditions + (component.period ? 2 : 0), component.pageFilters), component.controls))) {
        context.addIssue({ code: "custom", path: [...path, "views"], message: "请检查视图中的列和筛选范围。" })
    }
    if (component.columns) {
        const hidden = new Set(component.columns.filter((column) => column.hidden).map((column) => column.field))
        if (query.fields.every((field) => hidden.has(field))) {
            context.addIssue({ code: "custom", path: [...path, "columns"], ...publicRule("请至少保留一个可见的查询列。") })
        }
    }
}
