import { z } from "zod"
import { WORKSPACE_DOCUMENT_VERSION } from "../../../shared/schemas/workspace.js"
import { MAX_EDIT_OPERATIONS, workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import { allOrNothingSchema } from "./delivery.js"
import { proposalSchema } from "./workspace-tool-input.js"

// The model never submits a persisted document, private bindings, or a server revision.
// Concrete component and query contracts are checked after resolving the authorized scope.
const item = z.looseObject({})
const content = {
    create: item.optional(), replace: item.optional(),
    operations: z.array(item).min(1).max(MAX_EDIT_OPERATIONS).optional(),
    placement: workspaceOperationsSchema.shape.placement,
}
const { followUp, pendingTransforms, taskProgress } = proposalSchema.shape
export const deliveryOptions = {
    followUp, pendingTransforms, taskProgress, allOrNothing: allOrNothingSchema,
    continue: z.literal(true).optional().describe("仅本轮还需继续编排时暂存，不会写入已保存版本。"),
    baseRef: z.string().min(1).max(64).optional().describe("仅提交新增内容时引用最新暂存回执。省略即完整提案。"),
}
export const checkInput = z.strictObject(content)
export const workspaceRequest = checkInput.extend(deliveryOptions)
export type WorkspaceRequest = z.output<typeof workspaceRequest>

export function materializeRequest(input: WorkspaceRequest, selectedCount?: string) {
    const { create, replace, operations, placement, continue: more, baseRef, ...options } = input
    const selected = Number(!!create) + Number(!!replace) + Number(!!operations)
    if (selected !== 1 || placement !== undefined && (!operations || baseRef))
        return { error: "请只提交 create、operations、replace 中的一种。placement 仅用于完整的 operations。" }
    if (selectedCount) {
        const op = operations?.[0]
        if (!op || operations?.length !== 1 || op.type !== "component.update" || op.componentId !== selectedCount ||
            !op.changes || Object.keys(op).some(k => !["type", "componentId", "changes"].includes(k)) || placement ||
            baseRef || more || options.pendingTransforms)
            return { error: "当前仅可通过 component.update 修改选中的计数卡，请提供 componentId 和 changes。" }
        return { args: { ...options, mode: "count", candidate: op.changes } }
    }
    const doc = create ?? replace
    if (doc && Object.hasOwn(doc, "version")) return { error: "工作台版本由系统维护，不能指定 version。" }
    if ((baseRef || more) && (replace || options.followUp)) return { error: "分组暂存仅用于创建和增量操作，不能同时要求附加说明。" }
    const candidate = doc ? baseRef ? doc : { ...doc, version: WORKSPACE_DOCUMENT_VERSION } :
        { operations, ...(placement && { placement }) }
    return { args: {
        ...options, mode: create ? "create" : replace ? "replace" : "operations", candidate,
        ...(create && { independent: true as const }),
        ...((more || baseRef) && { stage: { ...(baseRef && { from: baseRef }), ...(more && { more }) } }),
    } }
}
