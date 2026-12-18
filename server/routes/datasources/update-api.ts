import type { FastifyRequest } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { apiEditSchema } from "../../../shared/schemas/api-source.js"

export function updateApiSource(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "无效的数据源。")
    const input = parseInput(apiEditSchema, request.body, "请检查 API 配置。")
    return withDatasourceSession(request, sessions, async () => sources.api.save(input, id))
}
