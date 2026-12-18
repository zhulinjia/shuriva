import type { FastifyRequest } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { runCreate, type CreateOperations } from "../../http/create-request.js"
import { apiEditSchema } from "../../../shared/schemas/api-source.js"

export function createApiSource(request: FastifyRequest, sources: DatasourceService, sessions: SessionService, operations: CreateOperations) {
    const input = parseInput(apiEditSchema, request.body, "请检查 API 配置。")
    return withDatasourceSession(request, sessions, async () =>
        runCreate(request, operations, "datasource", input, async receipt => sources.api.save(input, undefined, receipt)))
}
