import type { FastifyReply, FastifyRequest } from "fastify"
import { versionQueryRequestSchema } from "../../../shared/schemas/workspace-requests.js"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"
import { withRequestSignal } from "../../http/request-signal.js"
import { idParamsSchema } from "../../http/schemas/request.js"
import { parseInput } from "../../http/validation.js"
import type { WorkspaceService } from "../../workspaces/service.js"

export async function queryVersion(request: FastifyRequest, reply: FastifyReply, workspaces: WorkspaceService, sessions: SessionService) {
    const { id } = parseInput(idParamsSchema, request.params, "Invalid workspace")
    const input = parseInput(versionQueryRequestSchema, request.body, "无效的版本预览参数。")
    const result = await withRequestSignal(reply, (signal) => workspaces.queryVersion(id, input, {
        signal, pageInfo: request.headers["x-shuriva-page-info"] === "1",
    }))
    assertSessionCurrent(request, sessions)
    return result
}
