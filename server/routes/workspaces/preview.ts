import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import type { WorkspaceService } from "../../workspaces/service.js"
import { previewWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { parseInput } from "../../http/validation.js"

export async function previewWorkspace(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService) {
    const input = parseInput(previewWorkspaceSchema, request.body, "Invalid query")
    const result = await withRequestSignal(reply, (signal) => workspaces.previewResult(input, {
        signal, pageInfo: request.headers["x-shuriva-page-info"] === "1",
    }))
    assertSessionCurrent(request, sessions)
    return result
}
