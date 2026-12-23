import { EDIT_PLAN_PROMPT, STATISTIC_LABELS_PROMPT, TRANSFORM_PLAN_PROMPT, TRANSFORM_SOURCE_PROMPT } from "../prompt.js"
import { editPlanSchema } from "../schemas/edit-plan.js"
import { nameFieldsSchema } from "../schemas/statistic-labels.js"
import { planTransformSchema, writeTransformSchema } from "../schemas/transform-plan.js"
import { declarations } from "./declarations.js"

const planWorkspace = { name: "plan_workspace", description: EDIT_PLAN_PROMPT,
    inputSchema: editPlanSchema, rawInput: { compact: true as const } }
const planTransform = { name: "plan_transform", description: TRANSFORM_PLAN_PROMPT, inputSchema: planTransformSchema, rawInput: true as const }
const nameFields = { name: "name_fields", description: STATISTIC_LABELS_PROMPT, inputSchema: nameFieldsSchema }
const writeTransform = { name: "write_transform", description: TRANSFORM_SOURCE_PROMPT,
    inputSchema: writeTransformSchema, rawInput: true as const }

export function planningTools(task: "plan" | "labels" | "source", transforms = false) {
    if (task === "labels") return declarations([nameFields])
    if (task === "source") return declarations([writeTransform])
    return declarations(transforms ? [planWorkspace, planTransform] : [planWorkspace])
}
