import type { FastifyRequest } from "fastify"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function deleteDatasource(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    await withDatasourceSession(request, sessions, (assertCurrent) => sources.remove(id, assertCurrent))
    return { ok: true }
}
