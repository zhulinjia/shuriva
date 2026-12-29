import { protocolFields } from "../../../shared/schemas/protocol-fields.js"
import { z } from "zod"
import { editPlanSchema } from "../../workspaces/editing/schemas/edit-plan.js"
import { contracts, listCapabilitiesInputSchema } from "./capability-contracts.js"
import { deliverySchema, deliveryTargetsSchema } from "./delivery.js"
import { inspectFieldSchema, applyFieldDictionarySchema } from "./field-inspection.js"
import * as controls from "./control-intent.js"
import * as model from "./model-output.js"
import { proposalCorrectionSchema } from "./proposal-correction.js"
import { modelOperations, proposalDocument } from "./proposal-parameters.js"
import * as descriptions from "./source-descriptions.js"
import * as labels from "./statistic-labels.js"
import * as transforms from "./transform-plan.js"
import * as workspace from "./workspace-tool-input.js"
import { suggestRuleSchema } from "./workspace-memory.js"
import { taskProgressPageSchema } from "./task-progress-page.js"

// Index the static input declarations, including full on-demand contracts.
// Never traverse a model response, the tool executors or a live catalog here.
export const diagnosticFields = protocolFields([
    ...Object.values(workspace), ...Object.values(model), ...Object.values(controls),
    ...Object.values(transforms), ...Object.values(descriptions), ...Object.values(labels),
    inspectFieldSchema, applyFieldDictionarySchema, suggestRuleSchema, taskProgressPageSchema,
    proposalDocument(workspace.modelReadSchema, true, true), z.strictObject({ editPlan: editPlanSchema }),
    modelOperations, proposalCorrectionSchema, listCapabilitiesInputSchema, deliverySchema, deliveryTargetsSchema,
    ...contracts.values(),
])

export function objectFields(schema: unknown) {
    return schema instanceof z.ZodObject ? Object.keys(schema.shape) : undefined
}
