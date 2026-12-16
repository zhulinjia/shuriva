import type { FastifyReply, FastifyRequest } from "fastify"
import { profileRequestSchema } from "../../../shared/schemas/source-insights.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withRequestSignal } from "../../http/request-signal.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function profileField(request: FastifyRequest, reply: FastifyReply, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const input = parseInput(profileRequestSchema, request.body, "请核对需要分析的表和字段。")
    return withDatasourceSession(request, sessions, () => withRequestSignal(reply, signal => sources.profile(id, input, signal)))
}
