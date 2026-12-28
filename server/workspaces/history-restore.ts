import { isDeepStrictEqual } from "node:util"
import { apiActionsChanged, changedRecordForms } from "../../shared/workspace-binding-changes.js"
import { hasTransforms } from "../../shared/schemas/browser-transform.js"
import type { WorkspaceHistoryRequest } from "../../shared/schemas/workspace-requests.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { changedActionBindings } from "../actions/bindings.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceHistory } from "./history.js"
import type { TransformAccess, TransformActor } from "./transform-access.js"
import { assertTransformProtocol, sameTransformBindings } from "./transform-policy.js"
import type { TransformWrite } from "./transform-write.js"

function reviewHistoryBindings(before: WorkspaceDocument, after: WorkspaceDocument) {
    const actionsChanged = changedActionBindings(after, before).length || changedActionBindings(before, after).length ||
        apiActionsChanged(before, after) || changedRecordForms(before, after).length
    const relations = (doc: WorkspaceDocument) => doc.components.flatMap((item) => item.type === "table" && item.rowsFrom ? [[item.id, item.rowsFrom]] : [])
    const relationsChanged = JSON.stringify(relations(before)) !== JSON.stringify(relations(after))
    if (!actionsChanged && !relationsChanged) return
    const scope = actionsChanged && relationsChanged ? "操作绑定和表格关联" : actionsChanged ? "操作绑定" : "表格关联"
    throw new ServiceError("conflict", `此次恢复会更改工作台的${scope}。`, "workspace_history_review")
}

export function prepareHistoryRestore(
    history: Pick<WorkspaceHistory, "select" | "next">,
    baseline: StoredWorkspace,
    change: WorkspaceHistoryRequest,
    transforms: boolean,
    access?: TransformAccess,
    actor?: TransformActor,
) {
    const { id } = baseline
    let edit: TransformWrite | undefined
    const step = change.history === "restore"
        ? history.select(id, change.targetRevision)
        : history.next(id, change.history)
    const document = step.document
    assertTransformProtocol(baseline.document, transforms)
    assertTransformProtocol(document, transforms)
    if ((hasTransforms(baseline.document) || hasTransforms(document)) &&
        (change.transformMode || !sameTransformBindings(baseline.document, document))) {
        if (!change.transformMode || !actor || !access) {
            throw new ServiceError("conflict", "此操作涉及组件脚本，请确认恢复方式。", "workspace_transform_review")
        }
        edit = access.restore(baseline, step, change, actor)
    }
    if (step.direction === "restore" && isDeepStrictEqual(document, baseline.document)) {
        throw new ServiceError("conflict", "此版本与当前工作台内容相同。", "workspace_history_unchanged")
    }
    if (!change.confirmBindings) reviewHistoryBindings(baseline.document, document)
    return { step, edit }
}
