import { createHash, randomUUID } from "node:crypto"
import { componentRef } from "../operations/log-component.js"
import { readSessionScope } from "./request-access.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { uuidSchema } from "../../shared/schemas/identifiers.js"
import { DRAFT_LOG_HEADER, REQUEST_LOG_HEADER } from "../../shared/log-headers.js"
import { queryCode, type LogEvent } from "../../shared/schemas/log-center.js"
import type { LogCenter } from "../operations/log-center.js"
import { ServiceError } from "../errors.js"

type ServerEvent = Exclude<LogEvent, { kind: "runtime" }>
type Code = ServerEvent["code"]
type Outcome = ServerEvent["outcome"]
type Target = { workspaceId?: string; code?: Code; dispatched?: boolean; created?: boolean; componentRef?: string }
const locations = new WeakMap<FastifyRequest, Target>()

export function draftLogKey(request: FastifyRequest) {
    const draft = uuidSchema.safeParse(request.headers[DRAFT_LOG_HEADER]).data
    const session = draft && readSessionScope(request)
    return session ? createHash("sha256").update(session + "/" + draft).digest("hex") : undefined
}

export function actionProgress(request: FastifyRequest) {
    const target = locations.get(request) ?? {}
    locations.set(request, target)
    return target
}

// Endpoints without a workspace path attach only the parsed scope or the server-side receipt's owner.
export function logTarget(request: FastifyRequest, workspaceId?: string, code?: Code, componentId?: string) {
    locations.set(request, { workspaceId, code, componentRef: componentId && componentRef(componentId) })
}

const states = {
    prepared: "pending", pending: "pending", dispatching: "pending", executing: "pending",
    unknown: "unknown", accepted: "accepted", rejected: "rejected", not_sent: "failed",
    succeeded: "succeeded", failed: "failed", expired: "expired", cancelled: "cancelled",
} as const

function operationResult(code: Code, value: unknown): Outcome {
    if (code === "api_cancel") return "cancelled"
    if (code === "db_reconcile" && value && typeof value === "object" && "outcome" in value) {
        if (value.outcome === "present") return "reviewed_present"
        if (value.outcome === "absent") return "reviewed_absent"
    }
    if (["api_confirm", "api_resolve", "db_execute", "db_cancel", "note_execute", "note_cancel", "refund_execute"].includes(code)) {
        const state = value && typeof value === "object" && "state" in value && value.state
        return typeof state === "string" && Object.hasOwn(states, state) ? states[state as keyof typeof states] : "unknown"
    }
    if (code.endsWith("_prepare")) return "pending"
    return "succeeded"
}

function isQuery(code: Code): code is Extract<ServerEvent, { kind: "query" }>["code"] {
    return queryCode.options.some(value => value === code)
}

type Work = (request: FastifyRequest, reply: FastifyReply) => unknown

export function logRequests(logs: Pick<LogCenter, "record">) {
    return (action: Code, work: Work) => async (request: FastifyRequest, reply: FastifyReply) => {
        const startedAt = Date.now()
        const started = performance.now()
        const requestId = randomUUID()
        reply.header(REQUEST_LOG_HEADER, requestId)
        let rowCount: number | undefined
        let outcome: Outcome = "failed"
        let reason: ServerEvent["reason"]
        try {
            const value = await work(request, reply)
            if (reply.statusCode < 400) outcome = operationResult(action, value)
            if (isQuery(action) && outcome === "succeeded" && value && typeof value === "object" && "rows" in value &&
                Array.isArray(value.rows)) rowCount = value.rows.length
            return value
        } catch (error) {
            if (isQuery(action) && reply.raw.destroyed && !reply.raw.writableEnded) outcome = "cancelled"
            else {
                // A lost or denied receipt does not establish that a dispatched write failed.
                if (locations.get(request)?.dispatched) outcome = "unknown"
                reason = error instanceof ServiceError ? error.code : "internal"
            }
            throw error
        } finally {
            const target = locations.get(request)
            const code = target?.code ?? action
            const params = request.params
            const path = params && typeof params === "object" && "id" in params ? params.id : undefined
            const workspaceId = uuidSchema.safeParse(target?.workspaceId ?? path).data
            const base = { requestId, startedAt, workspaceId, outcome, reason, componentRef: target?.componentRef,
                elapsedMs: Math.round(performance.now() - started) }
            const draft = target?.created || (!workspaceId && (action === "preview" || action === "api_read"))
                ? draftLogKey(request) : undefined
            logs.record(isQuery(code) ? { ...base, kind: "query", code, rowCount } : { ...base, kind: "operation", code }, draft)
        }
    }
}
