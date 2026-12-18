import {
    apiCancelSchema, apiCancelledSchema, apiConfirmSchema, apiHistorySchema, apiPrepareSchema, apiReceiptSchema,
    apiResolveSchema, apiReviewSchema, apiRecordRequestSchema, apiRecordsSchema,
    type ApiConfirm, type ApiPrepare, type ApiResolve, type ApiRecordRequest,
} from "@shared/schemas/api-action"
import { api } from "./http"

const route = "/workspaces/api/actions/"

export function readActionRecords(input: ApiRecordRequest, signal: AbortSignal) {
    return api(route + "records", {
        method: "POST", body: apiRecordRequestSchema.parse(input), signal,
        response: { schema: apiRecordsSchema, message: "无法读取候选记录，请检查组件和字段权限。" },
    })
}

export function prepareAction(input: ApiPrepare) {
    return api(route + "prepare", {
        method: "POST", body: apiPrepareSchema.parse(input),
        response: { schema: apiReviewSchema, message: "无法核对操作，请检查配置。" },
    })
}

export function confirmAction(input: ApiConfirm) {
    return api(route + "confirm", {
        method: "POST", body: apiConfirmSchema.parse(input),
        response: { schema: apiReceiptSchema, message: "未收到有效回执，请核对操作记录。" },
    })
}

export function cancelAction(ticket: string) {
    return api(route + "cancel", {
        method: "POST", body: apiCancelSchema.parse({ ticket }),
        response: { schema: apiCancelledSchema, message: "未确认取消状态，授权将在到期后失效。" },
    })
}

export function resolveAction(input: ApiResolve) {
    return api(route + "resolve", {
        method: "POST", body: apiResolveSchema.parse(input),
        response: { schema: apiReceiptSchema, message: "未能确认登记状态，请刷新记录。" },
    })
}

export function actionHistory(id: string, signal: AbortSignal) {
    return api("/workspaces/" + encodeURIComponent(id) + "/api-actions", {
        signal, response: { schema: apiHistorySchema, message: "无法读取操作记录。" },
    })
}
