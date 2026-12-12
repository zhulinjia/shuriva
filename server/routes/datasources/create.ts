import { runCreate, type CreateOperations } from "../../http/create-request.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { datasourceInputSchema } from "../../../shared/schemas/datasource.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"

export async function createDatasource(request: FastifyRequest, reply: FastifyReply, sources: DatasourceService, operations: CreateOperations) {
    const input = parseInput(datasourceInputSchema, request.body, "Invalid datasource configuration")
    return reply.code(201).send(await runCreate(request, operations, "datasource", input, (operation) => sources.create(input, operation)))
}
