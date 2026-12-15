import { z } from "zod"
import { aiModelSelectionSchema, aiServiceIdSchema } from "./ai-settings.js"
import { uuidSchema } from "./identifiers.js"
import { workspaceDocumentSchema } from "./workspace.js"

import { MAX_ASSISTANT_DATASOURCES } from "../assistant-limits.js"
export { MAX_ASSISTANT_DATASOURCES }
export { assistantErrorSchema, type AssistantError } from "./assistant-error.js"

const revision = z.int().nonnegative()
const reference = z.string().min(1).max(16384)
const label = z.string().trim().min(1).max(512)
const instruction = z.string().trim().min(1).max(8000)
const choice = z.strictObject({ label, ref: reference.optional() })
const continuation = z.strictObject({
    goal: instruction.optional(),
    clarification: instruction.optional(),
    objectRef: reference.optional(),
    pageRef: reference.optional(),
    choices: z.array(choice).min(1).max(20).optional(),
    choicesRef: reference.optional(),
}).refine((item) => Boolean(item.choices) === Boolean(item.choicesRef)
    && (!item.pageRef || (!item.objectRef && !item.choices)))
export type AssistantContinuation = z.infer<typeof continuation>

const editor = {
    document: workspaceDocumentSchema,
    localRevision: revision,
    targetComponentId: z.string().min(1).max(255).optional(),
}
export const assistantTurnSchema = z.strictObject({
    requestId: uuidSchema,
    surface: z.enum(["create", "edit"]),
    instruction,
    datasourceIds: z.array(uuidSchema).max(MAX_ASSISTANT_DATASOURCES),
    aiModel: aiModelSelectionSchema.extend({ serviceId: aiServiceIdSchema, serviceRevision: revision }),
    editor: z.discriminatedUnion("kind", [
        z.strictObject({ ...editor, kind: z.literal("newDraft") }),
        z.strictObject({ ...editor, kind: z.literal("saved"), workspaceId: uuidSchema, revision }),
    ]).optional(),
    continuation: continuation.optional(),
    tableTarget: z.strictObject({ sourceId: uuidSchema, tableName: z.string().min(1).max(255) }).optional(),
}).refine((turn) => turn.surface === "edit" ? !!turn.editor && !turn.tableTarget : !turn.editor)
    .refine(({ tableTarget, datasourceIds, continuation }) => !tableTarget || (
        datasourceIds.length === 1 && tableTarget.sourceId === datasourceIds[0] && !continuation?.objectRef && !continuation?.pageRef
    ))
export type AssistantTurn = z.infer<typeof assistantTurnSchema>

const trace = { requestId: uuidSchema, traceId: uuidSchema }
const refs = { objectRef: reference.optional(), pageRef: reference.optional() }
const evidence = z.strictObject({
    kind: z.literal("evidence"),
    ref: label,
    title: z.string().min(1),
    columns: z.array(z.string()),
    rows: z.array(z.strictObject({ cells: z.array(z.string()), ...refs })),
    warning: z.string().optional(),
    ...refs,
})
export type EvidenceBlock = z.infer<typeof evidence>
export const evidencePageSchema = z.strictObject({ requestId: uuidSchema, pageRef: reference })
export const evidenceResponseSchema = z.strictObject({ ...trace, block: evidence })
const resultBlock = z.discriminatedUnion("kind", [
    evidence,
    z.strictObject({ kind: z.literal("text"), text: instruction, refs: z.array(label).max(8) }),
    z.strictObject({ kind: z.literal("question"), text: instruction, options: z.array(choice).max(20), choicesRef: reference.optional() }),
    z.strictObject({ kind: z.literal("draft"), mode: z.enum(["create", "edit"]), document: workspaceDocumentSchema,
        presentation: z.literal("live").optional() }),
])
export type AssistantBlock = z.infer<typeof resultBlock>
export const assistantResponseSchema = z.strictObject({
    ...trace,
    blocks: z.array(resultBlock).min(1).max(32)
        .refine((blocks) => blocks.filter(({ kind }) => kind === "draft" || kind === "question").length <= 1),
})
export type AssistantResponse = z.infer<typeof assistantResponseSchema>
