import { EDIT_PLAN_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT } from "../prompt.js"
import { nameFieldsSchema } from "../schemas/statistic-labels.js"
import { planTransformSchema, repairTransformSchema, writeTransformSchema } from "../schemas/transform-plan.js"
import { asSchema, jsonSchema, type JSONSchema7, type ToolSet } from "ai"
import { declarations, publicParameters } from "./declarations.js"
import { deliveryTargetsSchema } from "../schemas/delivery.js"
import { outline, planOutlineSchema } from "../schemas/tool-outline.js"
import { columnFormatSchema } from "../../../shared/schemas/workspace-blocks/value-format.js"
import { creationOverview } from "../schemas/proposal-parameters.js"
import { workspaceStageSchema, stageCreationDeltaSchema } from "../schemas/workspace-stage.js"
import { resultRecallSchema } from "../schemas/result-recall.js"

const planWorkspace = { name: "plan_workspace",
    description: EDIT_PLAN_PROMPT + "\nformatField 的 column 角色使用 display " + outline(columnFormatSchema) +
        "。按字段和格式选择适用参数，保留用户未要求改变的设置。",
    inputSchema: planOutlineSchema, rawInput: true as const }

export const recallTools = declarations([{
    name: "recall_results", inputSchema: resultRecallSchema, rawInput: true,
    description: "按 refs 取回本轮 results 中 deferred 的已核实资料，仅在确需细节时单独调用。不会重新查询数据源。",
}])

type ProposalScope = {
    goal?: string
    groups?: boolean
    continuing?: boolean
    brief?: boolean
}

// Only narrow the projected contract. The executable schema and delivery
// checks remain authoritative, including a declaration on the very first call.
function scopeProposal(schema: JSONSchema7, scope: ProposalScope) {
    const properties = { ...schema.properties }
    const mode = properties.mode
    if (mode && typeof mode === "object" && mode.enum && (scope.goal === "create" || scope.goal === "edit")) {
        const choices = mode.enum.filter(item => (item === "create") === (scope.goal === "create"))
        if (choices.length) properties.mode = { ...mode, enum: choices }
    }
    if (scope.groups) properties.stage = publicParameters(workspaceStageSchema, true)
    if (scope.continuing && scope.goal === "create" && properties.candidate) {
        properties.candidate = { anyOf: [properties.candidate, publicParameters(stageCreationDeltaSchema, true)] }
        // The full document's version and title do not belong to a delta.
        if (schema.allOf) schema = { ...schema, allOf: schema.allOf.slice(1) }
    }
    if (scope.brief && !scope.continuing && properties.candidate) {
        // Preserve the mode, targets and the ability to submit. The detailed
        // contracts are available on demand via list_workspace_capabilities.
        properties.candidate = { type: "object", description: "按 mode 提交。增量编辑填 operations 数组，整页提交完整文档。按需查 contract。" }
        const { definitions, ...overview } = schema
        if (definitions && !JSON.stringify({ ...overview, properties }).includes("#/definitions/")) return { ...overview, properties }
    }
    return { ...schema, properties }
}

// Task metadata belongs to the current workspace decision, never the shared
// tool registry or a provider. Preserve the effective step's projected schema.
export async function withDeliveryTargets(tools: ToolSet, discovering = false, scope: ProposalScope = {}) {
    const offered = { ...tools }
    for (const name of ["propose_workspace", "plan_workspace"]) {
        const tool = tools[name]
        if (!tool) continue
        let schema = discovering && name === "propose_workspace"
            ? publicParameters(creationOverview, "compact") : await asSchema(tool.inputSchema).jsonSchema
        if (name === "propose_workspace") schema = scopeProposal(schema, scope)
        const inputSchema = jsonSchema({ ...schema,
            properties: { ...schema.properties, targets: publicParameters(deliveryTargetsSchema, true) } })
        const multiple = name === "propose_workspace" && schema.properties?.independent &&
            typeof schema.properties.mode === "object" && schema.properties.mode.enum
        const description = multiple && scope.goal === "create" ? "新建独立工作台，mode=create，independent=true。"
            : multiple && scope.goal === "edit" ? "按本步的 mode 选项修改当前工作台，增量使用 operations，省略 independent。"
            : undefined
        offered[name] = description ? { description, inputSchema } : { ...tool, inputSchema }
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
    return declarations(transforms ? [planWorkspace, planTransform] : [planWorkspace])
}
