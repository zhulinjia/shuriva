import type { FastifyRequest } from "fastify"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"
import { apiImportSchema } from "../../../shared/schemas/api-source.js"

export function importApi(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { format, text } = parseInput(apiImportSchema, request.body, "请选择 cURL 或 OpenAPI。")
    return withDatasourceSession(request, sessions, async () => sources.api.import(format, text))
}
