import { runCreate, type CreateOperations } from "../../http/create-request.js"
import type { FastifyRequest, FastifyReply } from "fastify"
import { datasourceInputSchema } from "../../../shared/schemas/datasource.js"
import { parseInput } from "../../http/validation.js"
import type { DatasourceService } from "../../datasources/service.js"
import type { SessionService } from "../../auth/session.js"
import { withDatasourceSession } from "./session.js"

export async function createDatasource(
    request: FastifyRequest, reply: FastifyReply, sources: DatasourceService, operations: CreateOperations, sessions: SessionService,
) {
    const input = parseInput(datasourceInputSchema, request.body, "Invalid datasource configuration")
    const result = await withDatasourceSession(request, sessions, (assertCurrent) =>
        runCreate(request, operations, "datasource", input, (operation) => sources.create(input, operation, assertCurrent)))
    return reply.code(201).send(result)
}
