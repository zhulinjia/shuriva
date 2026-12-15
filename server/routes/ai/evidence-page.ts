import type { FastifyReply, FastifyRequest } from "fastify"
import { evidencePageSchema, evidenceResponseSchema } from "../../../shared/schemas/assistant-turn.js"
import type { Application } from "../../application.js"
import { startAssistantRequest } from "../../http/assistant-request.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { parseInput } from "../../http/validation.js"

export async function readEvidencePage(request: FastifyRequest, reply: FastifyReply, services: Pick<Application, "assistant" | "sessions">) {
    const { trace, session, authenticated } = startAssistantRequest(request, services.sessions)
    const { requestId, pageRef } = parseInput(evidencePageSchema, request.body, "分页请求无效，请刷新。")
    trace.requestId = requestId
    trace.stage = "sources"
    const block = await withRequestSignal(reply, (signal) => services.assistant.evidencePage(session, pageRef, signal, authenticated))
    trace.stage = "delivery"
    return evidenceResponseSchema.parse({ requestId, traceId: trace.traceId, block })
}
