import type { FastifyRequest } from "fastify"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export function listWorkspaces(request: FastifyRequest, workspaces: WorkspaceService) {
    const { view } = request.query as { view?: string }
    return view === "summary" ? workspaces.summaries() : workspaces.list(request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL)
}
