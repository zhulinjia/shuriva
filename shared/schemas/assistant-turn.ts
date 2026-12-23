import { identifier } from "./table-query.js"
import { z } from "zod"
import { businessRuleProposalSchema } from "./source-semantics.js"
import { aiModelSelectionSchema } from "./ai-settings.js"
import { uuidSchema } from "./identifiers.js"
import { workspaceDocumentSchema } from "./workspace.js"
import { transformProposalSchema } from "./transform-access.js"
import { blockedReasonSchema } from "./assistant-trace.js"

import { MAX_ASSISTANT_DATASOURCES, MAX_ASSISTANT_INSTRUCTION, MAX_DIALOGUE_REF } from "../assistant-limits.js"
export { MAX_ASSISTANT_DATASOURCES }
export { assistantErrorSchema, type AssistantError } from "./assistant-error.js"

const revision = z.int().nonnegative()
const reference = z.string().min(1).max(16384)
const dialogueRef = z.string().min(1).max(MAX_DIALOGUE_REF)
// A browser reload can resume only a sealed thread. Never persist the
// transcript, draft, unsubmitted text, tool arguments or interactive controls.
export const tabDialoguesSchema = z.array(z.strictObject({
    workspace: z.union([uuidSchema, z.literal("new")]),
    subject: z.enum(["sealed", "reselect"]).optional(),
    thread: z.strictObject({ conversationId: uuidSchema, dialogueRef, sourceIds: z.array(uuidSchema) }),
    sourceIds: z.array(uuidSchema).max(MAX_ASSISTANT_DATASOURCES),
    choice: z.union([z.literal("reselect"), z.strictObject({ model: aiModelSelectionSchema, fromDefault: z.boolean() })]).optional(),
}))
const label = z.string().trim().min(1).max(512)
const instruction = z.string().trim().min(1).max(MAX_ASSISTANT_INSTRUCTION)
const choice = z.strictObject({ label, ref: reference.optional() })
const continuation = z.strictObject({
    goal: instruction.optional(),
    previousInstruction: instruction.optional(),
    clarification: instruction.optional(),
    objectRef: reference.optional(),
    pageRef: reference.optional(),
    choices: z.array(choice).max(20).optional(),
    choicesRef: reference.optional(),
}).refine((item) => Boolean(item.choices) === Boolean(item.choicesRef)
    && (!item.pageRef || (!item.objectRef && !item.choices && !item.previousInstruction)))
export type AssistantContinuation = z.infer<typeof continuation>

const recentChange = z.strictObject({
    id: identifier, change: z.enum(["added", "updated", "moved"]), subviewId: identifier.optional(),
})
const recentEdits = z.strictObject({
    workspaceId: uuidSchema, revision,
    turns: z.array(z.array(recentChange).max(40)).min(1).max(3),
})
export type RecentEdits = z.infer<typeof recentEdits>

const editor = {
    document: workspaceDocumentSchema,
    localRevision: revision,
    targetComponentId: z.string().min(1).max(255).optional(),
}
export const assistantTurnSchema = z.strictObject({
    requestId: uuidSchema,
    conversationId: uuidSchema.optional(),
    dialogueRef: dialogueRef.optional(),
    resumeTable: z.literal(true).optional(),
    surface: z.enum(["create", "edit"]),
    instruction,
    datasourceIds: z.array(uuidSchema).min(1, "请至少选择一个数据源。").max(MAX_ASSISTANT_DATASOURCES),
    aiModel: aiModelSelectionSchema,
    editor: z.discriminatedUnion("kind", [
        z.strictObject({ ...editor, kind: z.literal("newDraft") }),
        z.strictObject({ ...editor, kind: z.literal("saved"), workspaceId: uuidSchema, revision, recent: recentEdits.optional() }),
    ]).optional(),
    continuation: continuation.optional(),
    tableTarget: z.strictObject({ sourceId: uuidSchema, tableName: z.string().min(1).max(255) }).optional(),
}).refine((turn) => turn.surface === "edit" ? !!turn.editor && !turn.tableTarget : !turn.editor)
    .refine(turn => !turn.dialogueRef || !!turn.conversationId)
    .refine(turn => !turn.resumeTable || (!!turn.dialogueRef && turn.surface === "create" &&
        turn.datasourceIds.length === 1 && !turn.tableTarget && !turn.continuation?.objectRef && !turn.continuation?.pageRef))
    .refine(({ tableTarget, datasourceIds, continuation }) => !tableTarget || (
        datasourceIds.length === 1 && tableTarget.sourceId === datasourceIds[0] && !continuation?.objectRef && !continuation?.pageRef
    ))
export type AssistantTurn = z.infer<typeof assistantTurnSchema>

const trace = { requestId: uuidSchema, traceId: uuidSchema }
const refs = { objectRef: reference.optional(), pageRef: reference.optional() }
const evidence = z.strictObject({
    kind: z.literal("evidence"),
    isApi: z.literal(true).optional(),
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
export const sqlProposalBlockSchema = z.strictObject({
    kind: z.literal("sql"), text: instruction, sourceId: uuidSchema, table: identifier,
    sql: z.string().min(1).max(8192), operation: z.enum(["select", "insert", "update", "delete"]),
    workspace: z.strictObject({ id: uuidSchema, revision }).optional(),
})
const resultBlock = z.discriminatedUnion("kind", [
    sqlProposalBlockSchema,
    evidence,
    z.strictObject({ kind: z.literal("text"), text: instruction, refs: z.array(label).max(8), blocked: blockedReasonSchema.optional(),
        privateContext: z.literal(true).optional(), subviewOwnerId: identifier.optional(),
        ruleProposal: businessRuleProposalSchema.optional() }),
    z.strictObject({ kind: z.literal("question"), text: instruction, options: z.array(choice).max(20), blocked: blockedReasonSchema.optional(),
        choicesRef: reference.optional(), privateContext: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal("draft"), mode: z.enum(["create", "edit"]), document: workspaceDocumentSchema,
        presentation: z.literal("live").optional() }),
])
export type AssistantBlock = z.infer<typeof resultBlock>
export function taskBlocker(blocks: readonly AssistantBlock[]) {
    for (const block of blocks) {
        if ((block.kind === "question" || block.kind === "text") && block.blocked) return block.blocked
    }
}
export const TRANSFORM_PROPOSAL_MESSAGE = "已准备好显示脚本。请核对目标和输入，试运行后再启用。工作台尚未修改。"
export const MAX_ASSISTANT_BLOCKS = 32
export const assistantResponseSchema = z.strictObject({
    ...trace,
    dialogueRef: dialogueRef.optional(),
    proposal: transformProposalSchema.optional(),
    blocks: z.array(resultBlock).min(1).max(MAX_ASSISTANT_BLOCKS)
        .refine((blocks) => blocks.filter(({ kind }) => kind === "draft" || kind === "question").length <= 1),
}).refine(({ blocks, proposal }) => !proposal || (blocks.length === 1 && blocks[0]?.kind === "text"
    && blocks[0].privateContext === true && blocks[0].refs.length === 0 && blocks[0].text === TRANSFORM_PROPOSAL_MESSAGE))
    .refine(({ blocks, proposal }) => {
        if (!taskBlocker(blocks)) return true
        const messages = blocks.filter(b => b.kind !== "evidence")
        const notice = messages[0]
        return !proposal && messages.length === 1 && (notice?.kind === "question" ? !notice.options.length
            : notice?.kind === "text" && !notice.ruleProposal && !notice.subviewOwnerId)
    })
export type AssistantResponse = z.infer<typeof assistantResponseSchema>
