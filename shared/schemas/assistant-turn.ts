import { assistantActivitySchema } from "./assistant-activity.js"
export type { AssistantActivity } from "./assistant-activity.js"
import { SQL_TEXT_LIMIT, sqlParameterSchema } from "./workspace-query.js"
import { identifier } from "./table-query.js"
import { z } from "zod"
import { taskProgressSchema } from "./task-progress.js"
import { resumeTaskSchema, ruleProposalsSchema, taskReceiptSchema } from "./workspace-memory.js"
import { dictionaryProposalSchema } from "./source-dictionary.js"
import { aiModelSelectionSchema } from "./ai-settings.js"
import { uuidSchema } from "./identifiers.js"
import { workspaceDocumentSchema } from "./workspace.js"
import { reuseReviewSchema } from "./record-layout.js"
import { transformProposalSchema } from "./transform-access.js"
import { blockedReasonSchema } from "./assistant-trace.js"
import { assistantErrorSchema } from "./assistant-error.js"

import { MAX_ASSISTANT_DATASOURCES, MAX_ASSISTANT_INSTRUCTION, MAX_DIALOGUE_REF } from "../assistant-limits.js"
export { MAX_ASSISTANT_DATASOURCES }
export { assistantErrorSchema, type AssistantError } from "./assistant-error.js"

const revision = z.int().nonnegative()
const reference = z.string().min(1).max(16384)
const dialogueRef = z.string().min(1).max(MAX_DIALOGUE_REF)
// UI observations have no authority. Only a server-loaded document proves a save.
const events = z.array(z.enum(["cancelled", "declined", "discarded", "undo", "redo", "restore", "refresh",
    "manual_edit", "save_failed", "failed", "sources_restricted", "sources_unavailable", "scope_changed"])).max(32).optional()
// A browser reload can resume only a sealed thread. Never persist the
// transcript, draft, unsubmitted text, tool arguments or interactive controls.
export const tabDialoguesSchema = z.array(z.strictObject({
    entryKey: z.string().min(1),
    workspace: z.union([uuidSchema, z.literal("new")]),
    subject: z.enum(["sealed", "reselect", "component"]).optional(),
    thread: z.strictObject({ conversationId: uuidSchema, dialogueRef: dialogueRef.optional(), sourceIds: z.array(uuidSchema), events,
        sourceIssue: z.enum(["sources_restricted", "sources_unavailable"]).optional() }),
    sourceIds: z.array(uuidSchema).max(MAX_ASSISTANT_DATASOURCES),
    choice: z.union([z.literal("reselect"), z.strictObject({ model: aiModelSelectionSchema, fromDefault: z.boolean() })]).optional(),
}))
const label = z.string().trim().min(1).max(512)
const instruction = z.string().trim().min(1).max(MAX_ASSISTANT_INSTRUCTION)
const tableSubject = z.strictObject({ sourceId: uuidSchema, tableName: z.string().min(1).max(255) })
const focus = tableSubject.partial().extend({ componentId: identifier.optional() })
    .refine(item => !!(item.componentId || item.tableName) && !!item.sourceId === !!item.tableName)
const choice = z.strictObject({ label, ref: reference.optional(), focus: tableSubject.optional() })
const continuation = z.strictObject({
    recentRule: z.strictObject({ componentId: identifier, field: identifier, ruleId: identifier }).optional(),
    objectRef: reference.optional(),
    pageRef: reference.optional(),
    choices: z.array(choice).min(1).max(20).optional(),
    choicesRef: reference.optional(),
    optionIndex: z.int().min(0).max(19).optional(),
}).refine((item) => Boolean(item.choices) === Boolean(item.choicesRef)
    && (item.choices ? item.optionIndex !== undefined && item.optionIndex < item.choices.length : item.optionIndex === undefined)
    && (!item.pageRef || (!item.objectRef && !item.choices && !item.recentRule)))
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
// Counts, heights and overflow from business content never enter this hint.
const pixels = z.int().positive()
const canvasSchema = z.strictObject({
    width: pixels,
    height: pixels,
    assistantExpanded: z.boolean(),
    localRevision: revision.optional(),
    containers: z.array(z.strictObject({
        id: identifier, width: pixels, rows: z.array(z.array(identifier).min(1)),
    })).optional(),
})

export const assistantTurnSchema = z.strictObject({
    canvas: canvasSchema.optional(),
    requestId: uuidSchema,
    conversationId: uuidSchema.optional(),
    dialogueRef: dialogueRef.optional(),
    events,
    consultation: z.literal(true).optional(),
    restoreHistory: z.literal(true).optional(),
    resumeTask: resumeTaskSchema.optional(),
    resumeTable: z.literal(true).optional(),
    surface: z.enum(["create", "edit"]),
    instruction,
    datasourceIds: z.array(uuidSchema).max(MAX_ASSISTANT_DATASOURCES),
    aiModel: aiModelSelectionSchema,
    editor: z.discriminatedUnion("kind", [
        z.strictObject({ ...editor, kind: z.literal("newDraft") }),
        z.strictObject({ ...editor, kind: z.literal("saved"), workspaceId: uuidSchema, revision, recent: recentEdits.optional() }),
    ]).optional(),
    continuation: continuation.optional(),
    // Focus is a hint only. Explicit table/component restrictions remain separate.
    focus: focus.optional(),
    tableTarget: tableSubject.optional(),
}).refine((turn) => turn.consultation
        ? !turn.editor && !turn.continuation && !turn.focus && !turn.resumeTable && !turn.tableTarget
        : !!turn.datasourceIds.length && (turn.surface === "edit" ? !!turn.editor : !turn.editor))
    .refine(turn => !turn.resumeTask || (turn.editor?.kind === "saved" && !turn.editor.targetComponentId &&
        !turn.tableTarget && !turn.resumeTable && !turn.continuation?.objectRef && !turn.continuation?.pageRef))
    .refine(turn => !(turn.tableTarget || turn.resumeTable) || !turn.editor?.targetComponentId)
    .refine(turn => !turn.dialogueRef || !!turn.conversationId)
    .refine(turn => !turn.resumeTable || (!!turn.dialogueRef &&
        turn.datasourceIds.length === 1 && !turn.tableTarget && !turn.continuation?.objectRef && !turn.continuation?.pageRef))
    .refine(({ tableTarget, datasourceIds, continuation }) => !tableTarget || (
        datasourceIds.length === 1 && tableTarget.sourceId === datasourceIds[0] && !continuation?.objectRef && !continuation?.pageRef
    ))
export type AssistantTurn = z.infer<typeof assistantTurnSchema>

const trace = { requestId: uuidSchema, traceId: uuidSchema }
const refs = { objectRef: reference.optional(), pageRef: reference.optional(), focus: tableSubject.optional() }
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
    sql: z.string().min(1).max(SQL_TEXT_LIMIT), parameters: sqlParameterSchema.optional(), operation: z.enum(["select", "insert", "update", "delete"]),
    workspace: z.strictObject({ id: uuidSchema, revision }).optional(),
})
const resultBlock = z.discriminatedUnion("kind", [
    sqlProposalBlockSchema,
    evidence,
    z.strictObject({ kind: z.literal("text"), text: instruction, refs: z.array(label).max(8), blocked: blockedReasonSchema.optional(),
        modelText: z.literal(true).optional(), systemFacts: instruction.optional(), privateContext: z.literal(true).optional(), subviewOwnerId: identifier.optional() }),
    z.strictObject({ kind: z.literal("question"), text: instruction, options: z.array(choice).max(20), blocked: blockedReasonSchema.optional(),
        modelText: z.literal(true).optional(), systemFacts: instruction.optional(), choicesRef: reference.optional(), privateContext: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal("draft"), mode: z.enum(["create", "edit"]), document: workspaceDocumentSchema,
        presentation: z.literal("live").optional(), reuse: reuseReviewSchema.optional() }),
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
    activity: assistantActivitySchema.optional(),
    transcript: z.array(z.strictObject({
        id: uuidSchema, question: z.string(), answer: z.string(), activity: assistantActivitySchema.optional(),
    })).max(96).optional(),
    proposal: transformProposalSchema.optional(),
    feedback: z.strictObject({
        taskReceipt: taskReceiptSchema.optional(), ruleProposals: ruleProposalsSchema.optional(),
        dictionaryProposal: dictionaryProposalSchema.optional(),
        action: assistantErrorSchema.shape.action, reviewEdit: z.literal(true).optional(), partial: z.literal(true).optional(),
        notices: z.array(z.string().min(1)), taskProgress: taskProgressSchema.optional(),
    }).optional(),
    blocks: z.array(resultBlock).min(1).max(MAX_ASSISTANT_BLOCKS)
        .refine(blocks => blocks.filter(block => block.kind === "draft").length <= 1 &&
            blocks.filter(block => block.kind === "question").length <= 1),
}).refine(({ feedback, blocks, proposal }) => !feedback?.dictionaryProposal || (!proposal && blocks.length === 1 &&
    blocks[0]?.kind === "text" && blocks[0].privateContext === true && blocks[0].refs.length === 0))
    .refine(({ blocks, proposal }) => !proposal || (blocks.length === 1 && blocks[0]?.kind === "text"
    && blocks[0].privateContext === true && blocks[0].refs.length === 0 && blocks[0].text === TRANSFORM_PROPOSAL_MESSAGE))
    .refine(({ blocks, proposal }) => {
        if (!taskBlocker(blocks)) return true
        const messages = blocks.filter(b => b.kind !== "evidence")
        const notice = messages[0]
        return !proposal && messages.length === 1 && (notice?.kind === "question" ? !notice.options.length
            : notice?.kind === "text" && !notice.subviewOwnerId)
    })
export type AssistantResponse = z.infer<typeof assistantResponseSchema>
