import { STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT } from "../prompt.js"
import { nameFieldsSchema } from "../schemas/statistic-labels.js"
import { planTransformSchema, repairTransformSchema, writeTransformSchema } from "../schemas/transform-plan.js"
import { asSchema, jsonSchema, type JSONSchema7, type ToolSet } from "ai"
import { declarations } from "./declarations.js"
import { resultRecallSchema } from "../schemas/result-recall.js"
import { organizeContextSchema } from "../schemas/working-memory.js"

export const recallTools = declarations([{
    name: "recall_results", inputSchema: resultRecallSchema, rawInput: true,
    description: "按 refs 取回本轮 results 中 deferred 的资料。需对照的页可一起取回，已显示的页直接用。不会重新查询数据源。",
}])

export const memoryTools = declarations([{
    name: "organize_context", inputSchema: organizeContextSchema, rawInput: true,
    description: "分别更新，省略的部分不变。focus 选择本轮优先保留的公开资料 ref。notes 摘录可见对话或当前请求的连续原文。goal、decision 仅用用户原话，proposal 为建议，open 为待核实事项。空数组清除。",
}])

type ProposalScope = {
    goal?: string
    groups?: boolean
    continuing?: boolean
}

// Transport adapters and the static checker use the same authorized operation names.
export async function proposalTools(tools: ToolSet, scope: ProposalScope = {}) {
    const tool = tools.propose_workspace
    if (!tool) return tools
    const offered = { ...tools }
    const schema = await asSchema(tool.inputSchema).jsonSchema
    const properties = { ...schema.properties }
    if (!scope.groups) delete properties.continue
    if (!scope.continuing) delete properties.baseRef
    if (scope.goal === "edit") delete properties.create
    if (scope.goal === "create") {
        delete properties.operations
        delete properties.placement
        delete properties.replace
    }
    const keys = ["create", "operations", "replace"].filter(key => properties[key])
    if (!keys.length) {
        delete offered.propose_workspace
        delete offered.check_workspace
        return offered
    }
    const contract: JSONSchema7 = { ...schema, properties, required: keys.length === 1 ? keys : [],
        ...(keys.length > 1 && { oneOf: keys.map(key => ({ required: [key] })) }) }
    offered.propose_workspace = { ...tool, inputSchema: jsonSchema(contract) }
    if (tools.check_workspace) {
        const check: JSONSchema7 = { type: "object", additionalProperties: false, required: contract.required,
            oneOf: contract.oneOf, properties: Object.fromEntries([...keys, ...(properties.placement ? ["placement"] : [])]
                .map(key => [key, key === "operations" ? { type: "array", items: { type: "object" } } :
                    key === "placement" ? properties.placement! : { type: "object" }])) }
        offered.check_workspace = { inputSchema: jsonSchema(check),
            description: "可选静态核对，使用 propose_workspace 相同的完整内容。仅普通操作，不提交、不访问数据库。" }
    }
    return offered
}
const planTransform = { name: "plan_transform", description: TRANSFORM_PLAN_PROMPT, inputSchema: planTransformSchema, rawInput: true as const }
const nameFields = { name: "name_fields", description: STATISTIC_LABELS_PROMPT, inputSchema: nameFieldsSchema, rawInput: true as const }
const writeTransform = { name: "write_transform", description: TRANSFORM_SOURCE_PROMPT,
    inputSchema: writeTransformSchema, rawInput: true as const }

export function planningTools(task: "plan" | "labels" | "source" | "repairSource", transforms = false) {
    if (task === "labels") return declarations([nameFields])
    if (task === "repairSource") return declarations([{ ...writeTransform, inputSchema: repairTransformSchema }])
    if (task === "source") return declarations([writeTransform])
    return declarations(transforms ? [planTransform] : [])
}
