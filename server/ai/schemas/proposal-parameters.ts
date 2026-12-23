import { z } from "zod"
import { WORKSPACE_QUERY_FILTER_LIMIT, querySchema, workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "./edit-plan.js"
import { countEditSchema } from "./model-output.js"
import { proposalSchema } from "./workspace-tool-input.js"

// Guidance only. The execution boundary retains the raw candidate for validation and bounded repair.
const regularDocument = workspaceProposalSchema.omit({ apiActions: true })
const creation = proposalSchema.extend({ mode: z.literal("create"), candidate: regularDocument })
const withApiActions = creation.extend({ candidate: workspaceProposalSchema.extend({
    apiActions: workspaceProposalSchema.shape.apiActions.describe("用已发现的写操作生成手动表单或按钮。仅填 id、datasourceId 和 operationId。仅有操作时 queries 和 components 都传空数组。实际值由用户填写，每次执行须单独确认。"),
}) })
const replacement = creation.extend({ mode: z.literal("replace") })
const operations = proposalSchema.extend({ mode: z.literal("operations"), candidate: workspaceOperationsSchema })
const editing = proposalSchema.extend({
    mode: proposalSchema.shape.mode.exclude(["count"]), candidate: z.union([workspaceOperationsSchema, regularDocument]),
})

// Keep whole-document and query-changing plans on the full contract. A patch
// with one-to-one properties needs only those properties of component.update.
export function updateParameters(plan: EditPlan) {
    const keys = new Set<string>()
    for (const action of plan.actions) {
        if (action.kind !== "update") return
        switch (action.aspect) {
            case "countFilters": keys.add("filters"); break
            case "controls": case "pageFilters": case "recordView": case "form":
            case "period": case "appearance": case "analysis": case "time":
                keys.add(action.aspect)
                break
            default: return
        }
    }
    const entry = workspaceOperationsSchema.shape.operations.element.options.find(item => "changes" in item.shape)
    if (!entry || !("changes" in entry.shape)) return
    const fields = Object.entries(entry.shape.changes.shape).filter(([name]) => keys.has(name))
    if (!fields.length || fields.length !== keys.size) return
    const patch = z.strictObject({ ...entry.shape, changes: z.strictObject(Object.fromEntries(fields)) })
    return operations.extend({ candidate: z.strictObject({
        operations: z.array(patch).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT),
    }) })
}

// For a plan consisting entirely of new cards or charts, describe the permitted
// increment without asking the model to reproduce or replace the current page.
// Table relationships and composite edits still need the full contract.
export function additionParameters(plan: EditPlan) {
    const types = new Set<string>()
    let count = 0
    for (const action of plan.actions) {
        if (action.kind !== "add" && action.kind !== "addView") return
        const outputs = action.kind === "add" ? action.outputs : ["chart"]
        count += outputs.length
        // Leave room for an independent query per component. Larger plans
        // may require full replacement to fit the operation count limit.
        if (2 * count > WORKSPACE_QUERY_FILTER_LIMIT) return
        for (const output of outputs) {
            if (output === "table" || output === "detail") return
            types.add(output === "metric" || output === "count" ? output : "chart")
        }
    }
    const entries = workspaceOperationsSchema.shape.operations.element.options.flatMap<z.ZodType>(entry => {
        const { shape } = entry
        if ("component" in shape) {
            const choices = shape.component.options.filter(option => types.has(option.shape.type.value))
            return [z.strictObject({ ...shape, component: choices.length === 1 ? choices[0]! : z.union(choices) })]
        }
        if (shape.type.value === "query.add" && types.size === 1 && types.has("count")) {
            const { id, datasourceId, table, fields, filters, lookup, distinct } = querySchema.shape
            return [z.strictObject({ type: shape.type, query: z.strictObject({
                id, datasourceId, table, filters, lookup, distinct,
                fields: fields.optional().describe("计数卡统计原始记录行数。普通计数可省略输出，去重时列出维度。"),
            }).describe("只用明细查询。计数卡自动计算行数，无需另加聚合。") })]
        }
        return shape.type.value === "query.add" || shape.type.value === "layout.update" ? [entry] : []
    })
    return operations.extend({ candidate: z.strictObject({
        placement: workspaceOperationsSchema.shape.placement,
        operations: z.array(z.union(entries)).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT),
    }) })
}

export const proposalParameters = {
    creation, withApiActions, replacement, operations, editing,
    count: z.strictObject({ mode: z.literal("count"), candidate: countEditSchema }),
    initial: {
        insert: proposalSchema.extend({ mode: operations.shape.mode }),
        new: proposalSchema.extend({ mode: creation.shape.mode }),
        edit: proposalSchema.extend({ mode: editing.shape.mode }),
    },
}
