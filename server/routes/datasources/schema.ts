import type { FastifyReply, FastifyRequest } from "fastify"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import { withRequestSignal } from "../../http/request-signal.js"
import type { DatasourceService } from "../../datasources/service.js"

export async function getDatasourceSchema(request: FastifyRequest, reply: FastifyReply, sources: DatasourceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid datasource")
    return withRequestSignal(reply, (signal) => sources.describe(id, signal))
}
