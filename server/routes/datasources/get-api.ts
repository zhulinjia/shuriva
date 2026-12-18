import type { FastifyRequest } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { idParamsSchema } from "../../http/schemas/request.js"

export function getApiSource(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的数据源。")
    return withDatasourceSession(request, sessions, async () => sources.api.settings(id))
}
