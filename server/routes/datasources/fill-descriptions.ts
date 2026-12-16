import type { FastifyReply, FastifyRequest } from "fastify"
import { descriptionBatchRequestSchema, descriptionBatchResultSchema } from "../../../shared/schemas/source-descriptions.js"
import type { Application } from "../../application.js"
import type { SessionService } from "../../auth/session.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withDatasourceSession } from "./session.js"

export async function fillDescriptions(request: FastifyRequest, reply: FastifyReply, descriptions: Application["descriptions"], sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const { cursor, table } = parseInput(descriptionBatchRequestSchema, request.body, "补全请求格式不正确。")
    return withDatasourceSession(request, sessions, current => withRequestSignal(reply, async signal =>
        descriptionBatchResultSchema.parse(await descriptions.fill(id, cursor, current, signal, table))))
}
