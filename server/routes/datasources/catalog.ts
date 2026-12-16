import type { FastifyRequest } from "fastify"
import { catalogAcceptanceSchema } from "../../../shared/schemas/datasource-metadata.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function acceptCatalog(request: FastifyRequest, sources: DatasourceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    const { version } = parseInput(catalogAcceptanceSchema, request.body, "请刷新数据结构。")
    return withDatasourceSession(request, sessions, (assertCurrent) => sources.acceptCatalog(id, version, assertCurrent))
}
