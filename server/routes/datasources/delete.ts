import type { FastifyRequest } from "fastify"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"

export async function deleteDatasource(request: FastifyRequest, sources: DatasourceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    await sources.remove(id)
    return { ok: true }
}
