import type { FastifyRequest } from "fastify"
import { updateWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function updateWorkspace(request: FastifyRequest, workspaces: WorkspaceService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace description")
    const input = parseInput(updateWorkspaceSchema, request.body, "Invalid workspace description")
    return workspaces.update(id, input.revision, input.document)
}
