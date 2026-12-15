import type { FastifyRequest } from "fastify"
import { updateWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function updateWorkspace(request: FastifyRequest, workspaces: WorkspaceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace description")
    const input = parseInput(updateWorkspaceSchema, request.body, "Invalid workspace description")
    const saved = await workspaces.update(id, input.revision, "history" in input ? input : input.document, () => assertSessionCurrent(request, sessions))
    return workspaces.withActionAvailability(saved)
}
