import { withRequestSignal } from "../../http/request-signal.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import { legacyQueryParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function runLegacyQuery(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService) {
    const { id, queryId } = parseInput(legacyQueryParamsSchema, request.params, "Invalid query")
    return withRequestSignal(reply, async (signal) => ({ rows: await workspaces.legacyQuery(id, queryId, signal) }))
}
