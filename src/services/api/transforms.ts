import {
    transformSourceResponseSchema, type TransformSourceRequest, type TransformRepairRequest,
    transformProposalSchema, transformTrialResponseSchema, transformRunResponseSchema, transformPauseResponseSchema, transformRenewResponseSchema,
    type TransformTrialRequest, type TransformRunRequest, type TransformPauseRequest,
} from "@shared/schemas/transform-access"
import { api } from "./http"

export function editTransform(body: TransformSourceRequest, signal: AbortSignal) {
    return api("/workspaces/transforms/source", {
        method: "POST", signal, body, response: { schema: transformSourceResponseSchema, message },
    })
}

const message = "脚本授权已失效，请刷新后重试。"
export function repairProposal(ref: string, code: TransformRepairRequest["code"], signal: AbortSignal) {
    return api("/assistant/transform-repair", {
        method: "POST", body: { ref, code }, signal,
        response: { schema: transformProposalSchema, message },
    })
}

export async function cancelProposal(ref: string) {
    await api("/assistant/transform-cancel", { method: "POST", body: { ref } }).catch(() => undefined)
}

export function authorizeTrial(body: TransformTrialRequest, signal: AbortSignal) {
    return api("/workspaces/transforms/trial", {
        method: "POST", signal, body, response: { schema: transformTrialResponseSchema, message },
    })
}

export function authorizeRun(body: TransformRunRequest, signal: AbortSignal) {
    return api("/workspaces/transforms/run", {
        method: "POST", signal, body, response: { schema: transformRunResponseSchema, message },
    })
}

export function renewTransforms(leases: string[], signal: AbortSignal) {
    return api("/workspaces/transforms/renew", {
        method: "POST", signal, body: { leases }, response: { schema: transformRenewResponseSchema, message },
    })
}

export function pauseTransform(body: TransformPauseRequest) {
    return api("/workspaces/transforms/pause", {
        method: "POST", body, response: { schema: transformPauseResponseSchema, message },
    })
}
