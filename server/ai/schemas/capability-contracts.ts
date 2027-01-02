import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { publicRule } from "../../../shared/schemas/protocol-fields.js"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { chartInteractionHelp } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import { layoutContainerSchema, layoutNodeSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { componentGuidance } from "../component-knowledge.js"
import { modelReadSchema } from "./workspace-tool-input.js"
import { componentContracts, publicOperationContracts } from "./proposal-parameters.js"

// Only static model input shapes may be requested here. Looking up a shape
// does not discover a record, verify a binding or grant a write capability.
export const contracts = new Map<string, z.ZodType>([
    ["query", modelReadSchema],
    // The input guard checks depth before parsing. Document the actual tree
    // shape that follows it, not the guard's unknown input.
    ["layout", layoutContainerSchema.out],
    ["actions", workspaceProposalSchema.shape.actions],
    ...componentContracts.map(entry => ["component." + entry.shape.type.value, entry] as const),
    ...publicOperationContracts.map(entry => ["operation." + entry.shape.type.value,
        "layout" in entry.shape ? z.strictObject({ ...entry.shape, layout: layoutNodeSchema.out }) : entry] as const),
])

// Follow only declared properties. Arrays share one item contract and record
// keys are data. Different definitions in a union need the enclosing section.
function property(schema: z.ZodType, name: string) {
    const seen = new Set<z.ZodType>()
    const fields = new Set<z.ZodType>()
    const keys = new Set<string>()
    function visit(node: unknown) {
        if (!(node instanceof z.ZodType) || seen.has(node)) return
        seen.add(node)
        if (node instanceof z.ZodObject) {
            for (const key of Object.keys(node.shape)) keys.add(key)
            if (Object.hasOwn(node.shape, name)) fields.add(node.shape[name])
        } else if (node instanceof z.ZodUnion) {
            for (const branch of node.options) visit(branch)
        } else if (node instanceof z.ZodOptional || node instanceof z.ZodNullable || node instanceof z.ZodDefault ||
            node instanceof z.ZodArray || node instanceof z.ZodLazy) visit(node.unwrap())
    }
    visit(schema)
    return { child: fields.size === 1 ? fields.values().next().value : undefined, ambiguous: fields.size > 1, keys }
}

function locate(contract: string, path: readonly (string | number)[]) {
    let schema = contracts.get(contract)
    if (!schema) return
    const fields: string[] = []
    const visited = new Set([schema])
    for (const key of path) {
        if (typeof key === "number") continue
        const { child, ambiguous, keys } = property(schema, key)
        if (!child || visited.has(child)) {
            const section = fields.join(".") || undefined
            const cause = /^\d+$|\[|\]/.test(key) ? "数组路径请省略下标" :
                ambiguous ? "该属性随组件或视图类型有多种定义" : child ? "不支持递归展开" : "未知属性"
            const choices = keys.size && !ambiguous ? "。可选属性 " + [...keys].join("、") : ""
            return { section, schema, reason: cause + "。请查看上一级 " + (section ?? contract) + choices }
        }
        visited.add(child)
        fields.push(key)
        schema = child
    }
    return { section: fields.join(".") || undefined, schema }
}

// Diagnostics can point to the closest safe parent. An explicit request
// must match exactly, including at a recursive or ambiguous branch.
export function contractSection(contract: string, path: readonly (string | number)[]) {
    return locate(contract, path)?.section
}

export function contractSchema(contract: string, section?: string) {
    if (section === undefined) return contracts.get(contract)
    const match = locate(contract, section.split("."))
    return match?.section === section ? match.schema : undefined
}

export function sectionReason(contract: string | undefined, section: string) {
    if (!contract || !contracts.has(contract)) return "缺少有效的 contract，请指定上一级定义，如 component.table。"
    const reason = locate(contract, section.split("."))?.reason
    if (!reason) return
    const usage = componentGuidance(contract)?.constraints ??
        (contract === "operation.component.add" || contract === "operation.component.update" ? chartInteractionHelp : undefined)
    return usage ? reason + "。" + usage : reason
}

export const listCapabilitiesInputSchema = z
    .object({
        sourceId: uuidSchema.optional(),
        category: z.enum(["query", "component", "interaction", "action", "edit", "sql", "display"]).optional(),
        contract: z.enum([...contracts.keys()]).optional().describe("选择一个参数定义，省略 category 时只返回该定义。"),
        section: z.string().optional().describe("只查 contract 内的属性和用法，如 controls.operator 或 changes.columns。省略数组下标。"),
    })
    .strict()
    .superRefine(({ contract, section }, ctx) => {
        if (section === undefined) return
        const reason = sectionReason(contract, section)
        if (reason) ctx.addIssue({ code: "custom", path: ["section"], ...publicRule(reason) })
    })
