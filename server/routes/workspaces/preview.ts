import { logTarget } from "../../http/workspace-log.js"
import type { SessionService } from "../../auth/session.js"
import { readWorkspacePage } from "./read-page.js"
import type { FastifyReply, FastifyRequest } from "fastify"
import type { TransformAccess, WorkspaceService } from "../../workspaces/service.js"
import { previewWorkspaceSchema } from "../../../shared/schemas/workspace-requests.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../../shared/schemas/browser-transform.js"
import { parseInput } from "../../http/validation.js"

export async function previewWorkspace(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService,
    transforms: TransformAccess) {
    const input = parseInput(previewWorkspaceSchema, request.body, "Invalid query")
    logTarget(request, input.baseline?.id, "preview", input.componentId)
    return readWorkspacePage(request, reply, sessions, (options) =>
        workspaces.previewResult(input, options, request.headers[TRANSFORM_HEADER] === TRANSFORM_PROTOCOL),
    transforms, { kind: "draft", baseline: input.baseline })
}
