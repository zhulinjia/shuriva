import {
    downloadSchema,
    exportConfirmSchema,
    exportPreparationSchema,
    exportPrepareSchema,
    exportTicketSchema,
    refundConfirmSchema,
    refundPreviewSchema,
    refundRequestSchema,
    refundStatusSchema,
    type ExportPreview,
    type ExportRequest,
    type RefundPreview,
    type RefundRequest,
} from "@shared/schemas/workflow"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { api, apiBlob, ApiError } from "./http"

export type WorkflowTarget = {
    workspaceId: string
    actionId: string
    query: WorkspaceQuery
}

function actionPath({ workspaceId, actionId }: WorkflowTarget) {
    return `/workspaces/${encodeURIComponent(workspaceId)}/actions/${encodeURIComponent(actionId)}`
}

export async function prepareExport(target: WorkflowTarget, input: ExportRequest, signal: AbortSignal) {
    const preview = await api(`${actionPath(target)}/export/prepare`, {
        method: "POST",
        body: exportPrepareSchema.parse({ ...input, offerColumns: input.columns ? undefined : true }),
        signal,
        response: { schema: exportPreparationSchema, message: "无法核对本次导出的范围。" },
    })
    const { query } = target
    if (preview.sourceId !== query.datasourceId || preview.table !== query.table ||
        preview.columns.some((field) => !query.fields.includes(field)) || preview.rowCount > (input.params?.table?.pageSize ?? query.limit) ||
        (input.columns && !("confirmation" in preview))) {
        throw new ApiError(502, "预检结果与当前表格不一致。", "invalid_response")
    }
    return preview
}

export async function downloadExport(target: WorkflowTarget, input: ExportRequest, preview: ExportPreview, signal: AbortSignal) {
    const ticket = await api(`${actionPath(target)}/export/execute`, {
        method: "POST",
        body: exportConfirmSchema.parse({ ...input, confirmation: preview.confirmation }),
        signal,
        response: { schema: exportTicketSchema, message: "无法获取下载凭证。" },
    })
    if (Date.now() >= ticket.expiresAt) throw new ApiError(410, "下载凭证已过期。")
    const csv = await apiBlob("/action-downloads", downloadSchema.parse({ token: ticket.token }), signal)
    if (csv.type.split(";")[0] !== "text/csv" || csv.size !== preview.byteCount) {
        throw new ApiError(502, "下载内容与预检不一致。", "invalid_response")
    }
    return csv
}

export async function prepareRefund(target: WorkflowTarget & { keyField: string }, input: RefundRequest, signal: AbortSignal) {
    const preview = await api(`${actionPath(target)}/refund/prepare`, {
        method: "POST",
        body: refundRequestSchema.parse(input),
        signal,
        response: { schema: refundPreviewSchema, message: "无法核对退款申请的目标。" },
    })
    const { query, keyField } = target
    if (preview.sourceId !== query.datasourceId || preview.table !== query.table ||
        preview.keyField !== keyField || preview.key !== input.key) {
        throw new ApiError(502, "预检结果与所选记录不一致。", "invalid_response")
    }
    return preview
}

const refundResponse = { schema: refundStatusSchema, message: "无法核对退款申请状态。" }

export async function submitRefund(target: WorkflowTarget, input: RefundRequest, preview: RefundPreview, signal: AbortSignal) {
    const status = await api(`${actionPath(target)}/refund/execute`, {
        method: "POST",
        body: refundConfirmSchema.parse({ ...input, confirmation: preview.confirmation }),
        signal,
        response: refundResponse,
    })
    if (status.executionId !== preview.executionId) throw new ApiError(502, refundResponse.message, "invalid_response")
    return status
}

export async function readRefundStatus(executionId: string, signal: AbortSignal) {
    const status = await api(`/refund-executions/${encodeURIComponent(executionId)}`, { signal, response: refundResponse })
    if (status.executionId !== executionId) throw new ApiError(502, refundResponse.message, "invalid_response")
    return status
}
