import type { FastifyRequest } from "fastify"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function getWorkspace(request: FastifyRequest, workspaces: WorkspaceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    return workspaces.requireWorkspace(id)
}
