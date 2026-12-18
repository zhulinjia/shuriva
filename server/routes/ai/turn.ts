import type { FastifyRequest, FastifyReply } from "fastify"
import { assistantResponseSchema, assistantTurnSchema, type AssistantResponse } from "../../../shared/schemas/assistant-turn.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { Application } from "../../application.js"
import { ServiceError } from "../../errors.js"
import { startAssistantRequest } from "../../http/assistant-request.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"

type Services = Pick<Application, "assistant" | "sessions" | "diagnostics">

export async function submitTurn(request: FastifyRequest, reply: FastifyReply, services: Services) {
    const { trace, session, authenticated } = startAssistantRequest(request, services.sessions)
    const input = parseInput(assistantTurnSchema, request.body, "请求内容无效，请刷新页面后重试。")
    trace.requestId = input.requestId
    const { traceId } = trace
    const run = services.diagnostics.start(session, input.requestId, traceId)
    const started = performance.now()
    let proposal: AssistantResponse["proposal"]
    try {
        const blocks = await withRequestSignal(reply, (signal) => services.assistant.turn(input, {
            session, signal, transformProtocol: request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL,
            onProposal(value) { proposal = value },
            assertCurrent() {
                if (!authenticated()) throw new ServiceError("unauthorized", "登录已失效，请重新登录。")
            },
            onStage(stage) { trace.stage = stage; run.stage(stage) },
            onToolEvent(event) {
                run.tool(event)
                request.log.info({ traceId, ...event }, "Assistant tool completed")
            },
            onDraftRejected: (issues) => request.log.warn({ traceId, issues }, "Assistant candidate rejected"),
            onUsage: (usage) => request.log.info({ traceId, provider: input.aiModel.provider, ...usage, stage: trace.stage, elapsedMs: Math.round(performance.now() - started) }, "Assistant turn ended"),
        }))
        const response = assistantResponseSchema.parse({ requestId: input.requestId, traceId, blocks, ...(proposal && { proposal }) })
        if (proposal) reply.header("Cache-Control", "no-store")
        request.log.info({ traceId, kinds: response.blocks.map(({ kind }) => kind) }, "Assistant results delivered")
        run.finish("succeeded")
        return response
    } catch (error) {
        run.finish(error instanceof ServiceError && error.reason === "ai_cancelled" ? "cancelled" : "failed")
        throw error
    }
}
