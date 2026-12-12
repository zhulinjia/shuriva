import type { FastifyRequest } from "fastify"
import type { WorkspaceService } from "../../workspaces/service.js"

export function listWorkspaces(request: FastifyRequest, workspaces: WorkspaceService) {
    const { view } = request.query as { view?: string }
    return view === "summary" ? workspaces.summaries() : workspaces.list()
}
