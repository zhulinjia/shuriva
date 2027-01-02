import { publicRule } from "../protocol-fields.js"
import type { z } from "zod"
import type { BindingKind, interactiveDocument } from "../workspace.js"
import { hasRowIdentity, type WorkspaceQuery } from "../workspace-query.js"
import { validRecordView } from "./record-view.js"

type RecordBlock = Extract<z.infer<typeof interactiveDocument>["components"][number], { type: "table" | "detail" }>

type Document = z.infer<typeof interactiveDocument>

export function bindingIssue(path: (string | number)[], bindingKind: BindingKind, publicReason: string) {
    return { code: "custom" as const, path, message: publicReason, params: { publicReason, bindingKind } }
}

function isInsertOnly(document: Document, component: Extract<RecordBlock, { type: "table" }>, query: WorkspaceQuery) {
    const ops = component.form?.operations
    return ops?.length === 1 && ops[0] === "insert" && !query.filters.length &&
        !component.subview && !component.controls?.length && !component.pageFilters && !component.recordView &&
        !component.transforms?.length && !component.views && !component.columns &&
        !document.actions?.some(a => a.trigger.componentId === component.id) &&
        !document.components.some(other => other.id !== component.id && other.type !== "placeholder" &&
            (other.queryId === query.id || other.type === "table" && other.rowsFrom?.componentId === component.id ||
                other.type === "detail" && other.rowFrom?.componentId === component.id))
}

export function validateRecordFields(document: Document, component: RecordBlock, query: WorkspaceQuery, path: (number | string)[], context: z.RefinementCtx) {
    if (component.type === "detail" && component.sections) {
        const seen = new Set<string>()
        const reason = "详情字段必须唯一，且应与当前查询输出匹配。"
        for (const [sectionIndex, section] of component.sections.entries()) {
            for (const [fieldIndex, { field }] of section.fields.entries()) {
                if (!query.fields.includes(field)) {
                    context.addIssue(bindingIssue([...path, "sections", sectionIndex, "fields", fieldIndex, "field"], "output_field", reason))
                } else if (seen.has(field)) {
                    context.addIssue({ code: "custom", path: [...path, "sections"], ...publicRule(reason) })
                }
                seen.add(field)
            }
        }
    }
    if (component.type === "table" && component.recordView && !validRecordView(component.recordView, query)) {
        context.addIssue({ code: "custom", path: [...path, "recordView"], ...publicRule("视图需要与本组件查询的输出字段和分组一致。") })
    }
    if (component.type === "table" && component.form) {
        if (component.form.standalone && !isInsertOnly(document, component, query)) {
            context.addIssue({ code: "custom", path: [...path, "form"], ...publicRule("独立表单和按钮仅用于新增，需使用单独的普通查询。请移除列表展示、筛选和关联操作。") })
        }
        const { keyField, fields, operations } = component.form
        const updates = operations.includes("update")
        const requiresExactFilters = updates || operations.includes("delete")
        if (!hasRowIdentity(query) || component.rowsFrom || query.identity !== keyField || !query.fields.includes(keyField) ||
            new Set(operations).size !== operations.length || new Set(fields.map(f => f.field)).size !== fields.length ||
            fields.some(f => !query.fields.includes(f.field)) ||
            operations.includes("insert") && !fields.length ||
            updates && !fields.some(f => f.field !== keyField) ||
            requiresExactFilters && query.filters.some(f => f.operator === "contains")) {
            context.addIssue({ code: "custom", path: [...path, "form"], ...publicRule("表单需要独立的普通表、主键和明确的输出字段。更新或删除暂不支持包含匹配的固定条件。") })
        }
    }
}
