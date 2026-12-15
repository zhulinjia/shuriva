import {
    actionStatusSchema,
    noteExecuteSchema,
    notePrepareSchema,
    notePreviewSchema,
    type NotePrepare,
    type NotePreview,
} from "@shared/schemas/note-action"
import { api, ApiError } from "./http"

export type NoteTarget = {
    workspaceId: string
    revision: number
    actionId: string
    datasourceId: string
    table: string
    keyField: string
}

const statusResponse = { schema: actionStatusSchema, message: "无法核对本次操作的状态。" }

function actionPath({ workspaceId, actionId }: NoteTarget) {
    return `/workspaces/${encodeURIComponent(workspaceId)}/actions/${encodeURIComponent(actionId)}`
}

export async function prepareNote(target: NoteTarget, input: NotePrepare) {
    const preview = await api(`${actionPath(target)}/prepare`, {
        method: "POST",
        body: notePrepareSchema.parse(input),
        signal: AbortSignal.timeout(15_000),
        response: { schema: notePreviewSchema, message: "无法核对本次修改的内容。" },
    })
    if (preview.sourceId !== target.datasourceId || preview.table !== target.table || preview.keyField !== target.keyField || preview.key !== input.key || preview.after !== input.note) {
        throw new ApiError(502, "预检信息与本次修改不一致。", "invalid_response")
    }
    return preview
}

export async function submitNote(target: NoteTarget, input: NotePrepare, preview: NotePreview, operation: "execute" | "cancel") {
    const status = await api(`${actionPath(target)}/${operation}`, {
        method: "POST",
        body: noteExecuteSchema.parse({ ...input, confirmation: preview.confirmation }),
        signal: AbortSignal.timeout(15_000),
        response: statusResponse,
    })
    if (status.executionId !== preview.executionId) throw new ApiError(502, statusResponse.message, "invalid_response")
    return status
}

export async function readNoteStatus(executionId: string, signal: AbortSignal) {
    const status = await api(`/action-executions/${encodeURIComponent(executionId)}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        response: statusResponse,
    })
    if (status.executionId !== executionId) throw new ApiError(502, statusResponse.message, "invalid_response")
    return status
}
