import type { FastifyRequest } from "fastify"
import { datasourcePreferencesSchema } from "../../../shared/schemas/datasource-metadata.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function updateDatasourceMetadata(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const preferences = parseInput(datasourcePreferencesSchema, request.body, "数据源说明格式不正确。")
    return withDatasourceSession(request, sessions, (assertCurrent) => sources.updateMetadata(id, preferences, assertCurrent))
}
